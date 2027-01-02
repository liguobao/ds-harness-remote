import { SESSION_LIST_SCOPE_BYTES } from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultSessionListPayloadKey,
  filterSessionListProjections,
  HostSessionListCache,
  isDefaultSessionListPayload,
} from '../src/session-list-cache.js'
import type { LocalTypertGateway, TypertRpcResult } from '../src/typert-gateway-contract.js'

describe('filterSessionListProjections', () => {
  type Values = Record<string, unknown>
  const row = (values: Values) => ({ sessionId: 's1', updatedAt: 1, projections: { asOfSeq: 1, values } })
  const readValues = (result: unknown): Values => {
    const items = (result as { value: { items: Array<{ projections: { values: Values } }> } }).value.items
    return items[0]!.projections.values
  }

  it('keeps the subagent roster projections that DSH 0.3 clients read from session/list rows', () => {
    const catalog = Array.from({ length: 25 }, (_, i) => ({
      id: `child-${i}`,
      createdAt: i,
      mode: 'continuable',
      label: `child ${i}: ${'review the login fix '.repeat(5)}`.trim(),
    }))
    expect(Buffer.byteLength(JSON.stringify(catalog), 'utf8')).toBeGreaterThan(4096)
    const values: Values = {
      agentTeam: { enabled: true, tasks: [] },
      subagentCatalog: catalog,
      subagentTiming: { settledMs: 1000, lastTurnCompleted: true },
      subagent: { mode: 'continuable', label: 'child', seq: 3 },
      title: 'Lead',
    }
    const result = filterSessionListProjections('session/list', { ok: true, value: { items: [row(values)] } })
    const kept = readValues(result)
    expect(kept.subagentCatalog).toEqual(catalog)
    expect(kept.subagentTiming).toEqual(values.subagentTiming)
    expect(kept.subagent).toEqual(values.subagent)
    expect(kept.title).toBe('Lead')
  })

  it('still drops unknown projections past their own 4 KiB cap', () => {
    const values: Values = {
      subagentCatalog: [{ id: 'child-0', createdAt: 0, mode: 'continuable', label: 'child' }],
      unknownThing: 'x'.repeat(5000),
    }
    const result = filterSessionListProjections('session/list', { ok: true, value: { items: [row(values)] } })
    const kept = readValues(result)
    expect(kept.subagentCatalog).toEqual(values.subagentCatalog)
    expect(kept).not.toHaveProperty('unknownThing')
  })

  it('preserves projections.kind when stripping archived sessions and their subagent descendants', () => {
    const result = filterSessionListProjections(
      'session/list',
      {
        ok: true,
        value: {
          items: [
            {
              sessionId: 'arch-cached',
              agentAvailable: false,
              updatedAt: 10,
              projections: { kind: 'cached', asOfSeq: 12, values: { title: 'Archived Cached', summary: 'Heavy' } },
            },
            {
              sessionId: 'arch-sequenced',
              agentAvailable: true,
              updatedAt: 11,
              projections: { kind: 'sequenced', asOfSeq: 15, values: { summary: 'Heavy Without Title' } },
            },
            {
              sessionId: 'arch-sub',
              parentSessionId: 'arch-cached',
              origin: 'subagent',
              agentAvailable: false,
              updatedAt: 12,
              projections: { kind: 'cached', asOfSeq: 4, values: { sessionTitle: 'Child Cached', turnOutline: [{ turn: 1 }] } },
            },
            {
              sessionId: 'arch-no-values',
              title: 'Header Only',
              updatedAt: 13,
              projections: { kind: 'migration-required' },
            },
          ],
        },
      },
      { archivedSessionIds: ['arch-cached', 'arch-sequenced', 'arch-no-values'], archivedFilter: 'all' },
    )
    expect(result).toEqual({
      ok: true,
      value: {
        items: [
          {
            sessionId: 'arch-cached',
            agentAvailable: false,
            title: 'Archived Cached',
            updatedAt: 10,
            projections: { kind: 'cached', asOfSeq: 12, values: { title: 'Archived Cached' } },
          },
          {
            sessionId: 'arch-sequenced',
            agentAvailable: true,
            updatedAt: 11,
            projections: { kind: 'sequenced', asOfSeq: 15, values: {} },
          },
          {
            sessionId: 'arch-sub',
            parentSessionId: 'arch-cached',
            origin: 'subagent',
            agentAvailable: false,
            title: 'Child Cached',
            updatedAt: 12,
            projections: { kind: 'cached', asOfSeq: 4, values: { title: 'Child Cached' } },
          },
          {
            sessionId: 'arch-no-values',
            title: 'Header Only',
            updatedAt: 13,
            projections: { kind: 'migration-required' },
          },
        ],
      },
    })
  })
})

describe('HostSessionListCache', () => {
  it('scopes the full scan to live registrations before applying row and byte limits', async () => {
    const payload = { args: { _request: {} } }
    const signal = new AbortController().signal
    const scope = { workspaceId: 'A' }
    const older = ['visible', 'blank-1', 'blank-2'].map((sessionId, i) => ({
      sessionId, blank: i !== 0, updatedAt: 1, cwd: 'D:/older',
    }))
    const recent = Array.from({ length: 2048 }, (_, i) => ({
      sessionId: 'new-' + i, updatedAt: i + 2, cwd: '/new',
    }))
    const members = older.map(row => row.sessionId)
    const workspace = { path: 'D:\\older\\', sessionIds: members, attachSession: vi.fn() }
    const readers = {
      readWorkspaceRegistry: () => ({ get: (id: string) => id === 'A' ? workspace : undefined }),
      readArchivedSessionIds: () => [] as string[],
    }
    await runScenarios([
      {
        name: 'a single canonical scan serves global, older, archived and legacy views without stale membership',
        run: async () => {
          const dispatch = vi.fn(async () => ({ ok: true as const, value: { items: [...recent, ...older] } }))
          const archived: string[] = []
          const cache = new HostSessionListCache(gateway({ dispatch }), { ...readers, readArchivedSessionIds: () => archived })
          try {
            const [global, scoped, legacy] = await Promise.all([
              cache.get(payload, signal, 'active', {}),
              cache.get(payload, signal, 'active', scope),
              cache.get(payload, signal),
            ])
            expect(global.returnedCount).toBe(2048)
            expect(global.result).toMatchObject({ value: { truncated: true } })
            expect(legacy.result).toEqual({ ok: true, value: { items: recent.slice().reverse() } })
            expect(scoped.result).toEqual({ ok: true, value: { items: older, truncated: false } })
            archived.push('blank-2')
            expect((await cache.get(payload, signal, 'active', scope)).result)
              .toEqual({ ok: true, value: { items: older.slice(0, 2), truncated: false } })
            expect((await cache.get(payload, signal, 'archived', scope)).result)
              .toEqual({ ok: true, value: { items: older.slice(2), truncated: false } })
            workspace.sessionIds = []
            expect((await cache.get(payload, signal, 'all', scope)).returnedCount).toBe(0)
            expect(dispatch).toHaveBeenCalledTimes(1)
            expect(dispatch).toHaveBeenCalledWith('session/list', payload, expect.any(AbortSignal))
          } finally {
            workspace.sessionIds = members
            await cache.close()
          }
        },
      },
      {
        name: 'check both root and membership after the scan, with no path fallback for a stale environment',
        run: async () => {
          const outsider = { ...older[0], sessionId: 'unregistered' }
          const moved = { ...older[1], cwd: 'D:/older-sibling' }
          const child = { ...older[2], parentSessionId: 'archived', origin: 'subagent' }
          const raw = { sessions: [older[0], outsider, moved, child, { sessionId: 'archived' }] }
          const dispatch = vi.fn(async () => ({ ok: true as const, value: raw }))
          let environment: string | undefined = 'current'
          const cache = new HostSessionListCache(gateway({ dispatch }), {
            readArchivedSessionIds: () => ['archived'],
            readWorkspaceRegistry: () => ({
              get: id => id === 'A' ? { ...workspace, defaultEnvironmentId: environment } : undefined,
              environments: { mainDirectory: id => {
                if (id !== 'current') throw new Error('removed')
                return 'D:/older'
              } },
            }),
          })
          try {
            expect((await cache.get(payload, signal, 'active', scope)).result)
              .toEqual({ ok: true, value: { items: [older[0]], truncated: false } })
            environment = 'removed'
            const missing = await cache.get(payload, signal, 'active', { workspaceId: 'unknown' })
            expect(missing.result).toEqual({ ok: true, value: { items: [], truncated: false } })
            expect((await cache.get(payload, signal, 'active', scope)).result).toEqual(missing.result)
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'exactly 2048 does not signal truncation, and a large UTF-8 value cannot escape the size limit',
        run: async () => {
          const dispatch = vi.fn()
            .mockResolvedValueOnce({ ok: true, value: recent })
            .mockResolvedValueOnce({ ok: true, value: [older[0], { ...older[1], title: '字'.repeat(700_000) }] })
          const cache = new HostSessionListCache(gateway({ dispatch }), readers)
          try {
            expect((await cache.get(payload, signal, 'all', {})).result).toMatchObject({ value: { truncated: false } })
            cache.invalidate()
            expect((await cache.get(payload, signal, 'all', scope)).result)
              .toEqual({ ok: true, value: { items: [older[0]], truncated: true } })
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'bound pending reads, reject superseded results and release permits for a new generation',
        run: async () => {
          let release!: (result: TypertRpcResult) => void
          const dispatch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
            .mockResolvedValue({ ok: true, value: { items: [] } })
          const cache = new HostSessionListCache(gateway({ dispatch }), readers)
          try {
            const reads = Array.from({ length: 8 }, () => cache.get(payload, signal, 'active', scope))
            await expect(cache.get(payload, signal, 'active', scope)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
            cache.invalidate({ clearWorkspaceRoots: true })
            release({ ok: true, value: { items: older } })
            await Promise.all(reads.map(read => expect(read).rejects.toMatchObject({ code: 'HARNESS_UNAVAILABLE' })))
            expect((await cache.get(payload, signal, 'active', scope)).returnedCount).toBe(0)
          } finally {
            await cache.close()
          }
        },
      },
    ])
  })

  it('pages all matching rows past the legacy cap and rejects a changed view', async () => {
    const signal = new AbortController().signal
    const rows = Array.from({ length: 2051 }, (_, i) => ({ sessionId: 's' + i, updatedAt: 2051 - i, cwd: '/a' }))
    const members = rows.slice(1).map(row => row.sessionId)
    const dispatch = vi.fn(async (_endpoint: string, _payload: unknown) => ({ ok: true as const, value: { items: rows } }))
    const cache = new HostSessionListCache(gateway({ dispatch }), {
      readWorkspaceRegistry: () => ({ get: () => ({ path: '/a', sessionIds: members, attachSession: vi.fn() }) }),
      readArchivedSessionIds: () => ['s2050'],
    })
    const page = async (workspaceId?: string, cursor?: string, limit = 2048) => {
      const payload = { args: { _request: cursor ? { cursor } : {} } }
      const { result } = await cache.get(payload, signal, 'active', { workspaceId, limit })
      if (!result.ok) throw new Error('read failed')
      return result.value as { items: typeof rows; nextCursor?: string; truncated: boolean }
    }
    try {
      const global = await page()
      expect(global.items).toEqual(rows.slice(0, 2048))
      expect(await page(undefined, global.nextCursor)).toEqual({ items: rows.slice(2048, -1), truncated: false })
      const scoped = await page('A')
      expect(scoped.items).toEqual(rows.slice(1, 2049))
      expect(await page('A', scoped.nextCursor, 1)).toEqual({ items: [rows[2049]], truncated: false })
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch.mock.calls[0]?.[1]).toEqual({ args: { _request: {} } })
      await expect(page('A', global.nextCursor)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await expect(page('B', scoped.nextCursor)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await expect(cache.get({ args: { _request: { cursor: scoped.nextCursor } } }, signal, 'all', { workspaceId: 'A' }))
        .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      members.shift()
      await expect(page('A', scoped.nextCursor)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    } finally {
      await cache.close()
    }
  })

  it('budgets final UTF-8 rows and cursor bytes, advancing over a single oversized summary', async () => {
    const signal = new AbortController().signal
    const giant = { sessionId: 'giant', title: '字'.repeat(700_000) }
    const a = { sessionId: 'A', title: '字'.repeat(400_000) }
    const b = { sessionId: 'B', title: '字'.repeat(400_000) }
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { items: [giant, a, b] } }))
    const cache = new HostSessionListCache(gateway({ dispatch }), {
      readWorkspaceRegistry: () => ({ get: () => undefined }), readArchivedSessionIds: () => [],
    })
    try {
      const payload = { args: { _request: {} } }
      const { result } = await cache.get(payload, signal, 'all', {})
      if (!result.ok) throw new Error('read failed')
      const first = result.value as { items: unknown[]; nextCursor: string; truncated: boolean }
      expect(first.items).toEqual([a])
      expect(first.truncated).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(SESSION_LIST_SCOPE_BYTES)
      const next = await cache.get({ args: { _request: { cursor: first.nextCursor } } }, signal, 'all', {})
      // No cursor remains, but the full traversal omitted the first row.
      expect(next.result).toEqual({ ok: true, value: { items: [b], truncated: true } })
      const changed = first.nextCursor.replace('.skip.', '.full.')
      await expect(cache.get({ args: { _request: { cursor: changed } } }, signal, 'all', {}))
        .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      const compact = await cache.get(payload, signal, 'all', {
        projectRow: row => ({ sessionId: (row as typeof giant).sessionId }),
      })
      expect(compact.result).toEqual({ ok: true, value: {
        items: [{ sessionId: 'giant' }, { sessionId: 'A' }, { sessionId: 'B' }], truncated: false,
      } })
      expect(dispatch).toHaveBeenCalledTimes(1)
    } finally {
      await cache.close()
    }
  })

  it('detects canonical default session/list payloads and bypasses scoped, request-alias, or probe payloads', () => {
    expect(defaultSessionListPayloadKey({ args: {} })).toBe('empty')
    expect(defaultSessionListPayloadKey({ args: { _request: {} } })).toBe('_request')
    expect(isDefaultSessionListPayload({ args: {} })).toBe(true)
    expect(isDefaultSessionListPayload({ args: { _request: {} } })).toBe(true)

    expect(defaultSessionListPayloadKey({ args: { request: {} } })).toBeUndefined()
    expect(isDefaultSessionListPayload({ args: { request: {} } })).toBe(false)
    expect(isDefaultSessionListPayload({ args: { __remoteCapabilityProbe: true } })).toBe(false)
    expect(isDefaultSessionListPayload({ args: { projectId: 'proj-1' } })).toBe(false)
    expect(isDefaultSessionListPayload({ args: { workspacePath: '/repo' } })).toBe(false)
    expect(isDefaultSessionListPayload({ args: { cursor: 'c1' } })).toBe(false)
    expect(isDefaultSessionListPayload({ args: { request: { limit: 10 } } })).toBe(false)
    expect(isDefaultSessionListPayload({ args: {}, extra: true })).toBe(false)
    expect(isDefaultSessionListPayload(null)).toBe(false)
  })

  it('covers cache hit/TTL expiry, single-flight coalescing, payload shape isolation, isolated caller abort, invalidation epoch race, failure pass-through, full workspaceRoots, and close cleanup', async () => {
    await runScenarios([
      {
        name: 'caches filtered results within TTL and refreshes after expiration',
        run: async () => {
          let now = 1_000
          let monotonic = 50
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => {
            monotonic += 25
            return {
              ok: true,
              value: {
                items: [
                  {
                    sessionId: 's1',
                    updatedAt: 10,
                    cwd: '/workspace/one',
                    projections: { asOfSeq: 1, values: { title: 'Title 1' } },
                  },
                ],
              },
            }
          })
          const cache = new HostSessionListCache(
            gateway({ dispatch }),
            { ttlMs: 30_000, now: () => now, monotonicNow: () => monotonic },
          )
          const first = await cache.get({ args: { _request: {} } }, new AbortController().signal)
          expect(first.cache).toBe('miss')
          expect(first.scannedCount).toBe(1)
          expect(first.returnedCount).toBe(1)
          expect(first.scanDurationMs).toBe(25)
          expect(first.result).toEqual({
            ok: true,
            value: {
              items: [
                {
                  sessionId: 's1',
                  updatedAt: 10,
                  cwd: '/workspace/one',
                  title: 'Title 1',
                  projections: { asOfSeq: 1, values: { title: 'Title 1' } },
                },
              ],
            },
          })

          now += 29_999
          const second = await cache.get({ args: { _request: {} } }, new AbortController().signal)
          expect(second.cache).toBe('hit')
          expect(second.scanDurationMs).toBe(0)
          expect(dispatch).toHaveBeenCalledTimes(1)

          now += 1
          const third = await cache.get({ args: { _request: {} } }, new AbortController().signal)
          expect(third.cache).toBe('miss')
          expect(dispatch).toHaveBeenCalledTimes(2)
          await cache.close()
        },
      },
      {
        name: 'coalesces concurrent callers with same payload key and keeps Host scan alive when one waiter aborts',
        run: async () => {
          let release!: (value: TypertRpcResult) => void
          let scanSignal!: AbortSignal
          const dispatch = vi.fn((_endpoint: string, _payload: unknown, signal: AbortSignal) => {
            scanSignal = signal
            return new Promise<TypertRpcResult>(resolve => { release = resolve })
          })
          const cache = new HostSessionListCache(gateway({ dispatch }))

          const controller1 = new AbortController()
          const p1 = cache.get({ args: { _request: {} } }, controller1.signal)
          const p2 = cache.get({ args: { _request: {} } }, new AbortController().signal)

          expect(dispatch).toHaveBeenCalledTimes(1)
          controller1.abort(new DOMException('client-1 timed out', 'TimeoutError'))
          await expect(p1).rejects.toMatchObject({ name: 'TimeoutError' })
          expect(scanSignal.aborted).toBe(false)

          release({ ok: true, value: { items: [{ sessionId: 's1', cwd: '/repo' }] } })
          const r2 = await p2
          expect(r2.cache).toBe('coalesced')
          expect(r2.scannedCount).toBe(1)
          expect(r2.returnedCount).toBe(1)

          const r3 = await cache.get({ args: { _request: {} } }, new AbortController().signal)
          expect(r3.cache).toBe('hit')
          expect(dispatch).toHaveBeenCalledTimes(1)
          await cache.close()
        },
      },
      {
        name: 'isolates empty vs _request payload shapes so strict gateway errors never poison or bypass validation',
        run: async () => {
          let releaseValidScan!: (value: TypertRpcResult) => void
          const dispatch = vi.fn(async (_endpoint: string, payload: unknown): Promise<TypertRpcResult> => {
            const args = (payload as { args?: Record<string, unknown> })?.args
            if (args && '_request' in args) {
              return await new Promise<TypertRpcResult>(resolve => { releaseValidScan = resolve })
            }
            return {
              ok: false,
              error: { code: 'gateway/arguments-invalid', message: 'Expected _request', details: {} },
            }
          })
          const cache = new HostSessionListCache(gateway({ dispatch }))

          const invalidConcurrent = cache.get({ args: {} }, new AbortController().signal)
          const validConcurrent = cache.get({ args: { _request: {} } }, new AbortController().signal)
          const workspaceRootConcurrent = cache.resolveWorkspaceRoot('s1', new AbortController().signal)

          await expect(invalidConcurrent).resolves.toMatchObject({
            cache: 'miss',
            result: { ok: false, error: { code: 'gateway/arguments-invalid' } },
          })

          releaseValidScan({ ok: true, value: { items: [{ sessionId: 's1', cwd: '/workspace/strict' }] } })
          await expect(validConcurrent).resolves.toMatchObject({
            cache: 'miss',
            result: { ok: true, value: { items: [{ sessionId: 's1', cwd: '/workspace/strict' }] } },
          })
          await expect(workspaceRootConcurrent).resolves.toBe('/workspace/strict')
          expect(dispatch).toHaveBeenCalledTimes(2)

          // Warm _request cache must NOT let invalid { args: {} } bypass gateway validation.
          const hotValid = await cache.get({ args: { _request: {} } }, new AbortController().signal)
          expect(hotValid.cache).toBe('hit')
          const rejectedEmpty = await cache.get({ args: {} }, new AbortController().signal)
          expect(rejectedEmpty.result).toMatchObject({ ok: false, error: { code: 'gateway/arguments-invalid' } })
          expect(dispatch).toHaveBeenCalledTimes(3)
          await cache.close()
        },
      },
      {
        name: 'handles all waiters aborting without unhandled rejections',
        run: async () => {
          let rejectDispatch!: (reason?: unknown) => void
          const dispatch = vi.fn(() => new Promise<TypertRpcResult>((_resolve, reject) => {
            rejectDispatch = reject
          }))
          const cache = new HostSessionListCache(gateway({ dispatch }))
          const c1 = new AbortController()
          const p1 = cache.get({ args: {} }, c1.signal)
          c1.abort()
          await expect(p1).rejects.toThrow()
          rejectDispatch(new Error('late scan failure'))
          await Promise.resolve()
          await Promise.resolve()
          await cache.close()
        },
      },
      {
        name: 'prevents invalidated in-flight scan from repopulating stale cache',
        run: async () => {
          let call = 0
          let releaseFirst!: (value: TypertRpcResult) => void
          let releaseSecond!: (value: TypertRpcResult) => void
          const dispatch = vi.fn(() => {
            call += 1
            if (call === 1) return new Promise<TypertRpcResult>(resolve => { releaseFirst = resolve })
            return new Promise<TypertRpcResult>(resolve => { releaseSecond = resolve })
          })
          const cache = new HostSessionListCache(gateway({ dispatch }))

          const first = cache.get({ args: {} }, new AbortController().signal)
          cache.invalidate()
          const second = cache.get({ args: {} }, new AbortController().signal)
          expect(dispatch).toHaveBeenCalledTimes(2)

          releaseFirst({ ok: true, value: { items: [{ sessionId: 'stale', cwd: '/stale' }] } })
          expect((await first).result).toEqual({ ok: true, value: { items: [{ sessionId: 'stale', cwd: '/stale' }] } })

          releaseSecond({ ok: true, value: { items: [{ sessionId: 'fresh', cwd: '/fresh' }] } })
          expect((await second).result).toEqual({ ok: true, value: { items: [{ sessionId: 'fresh', cwd: '/fresh' }] } })

          const third = await cache.get({ args: {} }, new AbortController().signal)
          expect(third.cache).toBe('hit')
          expect(third.result).toEqual({ ok: true, value: { items: [{ sessionId: 'fresh', cwd: '/fresh' }] } })
          await cache.close()
        },
      },
      {
        name: 'never caches failed responses or rejections',
        run: async () => {
          const dispatch = vi.fn<LocalTypertGateway['dispatch']>()
            .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/internal', message: 'fail', details: {} } })
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce({ ok: true, value: { items: [{ sessionId: 'ok-1', cwd: '/ok' }] } })
          const cache = new HostSessionListCache(gateway({ dispatch }))

          const failed = await cache.get({ args: {} }, new AbortController().signal)
          expect(failed.result.ok).toBe(false)
          await expect(cache.get({ args: {} }, new AbortController().signal)).rejects.toThrow('boom')
          const recovered = await cache.get({ args: {} }, new AbortController().signal)
          expect(recovered.cache).toBe('miss')
          expect(recovered.result).toEqual({ ok: true, value: { items: [{ sessionId: 'ok-1', cwd: '/ok' }] } })
          expect(dispatch).toHaveBeenCalledTimes(3)
          await cache.close()
        },
      },
      {
        name: 'resolves workspace roots from pre-trimmed catalog including subagents and rows beyond 2048, and falls back to live scan on cache miss',
        run: async () => {
          const rows = [
            ...Array.from({ length: 2_060 }, (_, index) => ({
              sessionId: `root-${index}`,
              updatedAt: index,
              cwd: `/workspaces/root-${index}`,
            })),
            {
              sessionId: 'child-1',
              parentSessionId: 'root-2059',
              origin: 'subagent',
              updatedAt: 9_999,
              cwd: '/workspaces/subagent-child',
            },
          ]
          let includeNewChild = false
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => ({
            ok: true,
            value: {
              items: includeNewChild
                ? [
                    ...rows,
                    {
                      sessionId: 'new-child',
                      parentSessionId: 'root-2059',
                      origin: 'subagent',
                      updatedAt: 10_000,
                      cwd: '/workspaces/new-child',
                    },
                  ]
                : rows,
            },
          }))
          const cache = new HostSessionListCache(gateway({ dispatch }))

          const list = await cache.get({ args: {} }, new AbortController().signal)
          expect(list.scannedCount).toBe(2_061)
          expect(list.returnedCount).toBe(2_048)
          expect(((list.result as { ok: true; value: { items: unknown[] } }).value).items).toHaveLength(2_048)

          await expect(cache.resolveWorkspaceRoot('root-0', new AbortController().signal)).resolves.toBe('/workspaces/root-0')
          await expect(cache.resolveWorkspaceRoot('child-1', new AbortController().signal)).resolves.toBe('/workspaces/subagent-child')
          expect(dispatch).toHaveBeenCalledTimes(1)

          includeNewChild = true
          await expect(cache.resolveWorkspaceRoot('new-child', new AbortController().signal)).resolves.toBe('/workspaces/new-child')
          expect(dispatch).toHaveBeenCalledTimes(2)

          await expect(cache.resolveWorkspaceRoot('missing', new AbortController().signal)).resolves.toBeUndefined()
          expect(dispatch).toHaveBeenCalledTimes(3)
          await cache.close()
        },
      },
      {
        name: 'resolveWorkspaceRoot reuses an in-flight empty scan when successful and falls back to _request if empty is rejected',
        run: async () => {
          let releaseEmptyOk!: (value: TypertRpcResult) => void
          const dispatchSuccess = vi.fn(() => new Promise<TypertRpcResult>(resolve => { releaseEmptyOk = resolve }))
          const cacheSuccess = new HostSessionListCache(gateway({ dispatch: dispatchSuccess }))

          const emptyList = cacheSuccess.get({ args: {} }, new AbortController().signal)
          const resolvedFromEmpty = cacheSuccess.resolveWorkspaceRoot('s-empty', new AbortController().signal)
          expect(dispatchSuccess).toHaveBeenCalledTimes(1)

          releaseEmptyOk({ ok: true, value: { items: [{ sessionId: 's-empty', cwd: '/workspaces/from-empty' }] } })
          await expect(emptyList).resolves.toMatchObject({ cache: 'miss' })
          await expect(resolvedFromEmpty).resolves.toBe('/workspaces/from-empty')
          await cacheSuccess.close()

          let releaseEmptyErr!: (value: TypertRpcResult) => void
          const dispatchFallback = vi.fn((_endpoint: string, payload: unknown) => {
            const args = (payload as { args?: Record<string, unknown> })?.args
            if (args && '_request' in args) {
              return Promise.resolve({
                ok: true as const,
                value: { items: [{ sessionId: 's-strict', cwd: '/workspaces/strict-fallback' }] },
              })
            }
            return new Promise<TypertRpcResult>(resolve => { releaseEmptyErr = resolve })
          })
          const cacheFallback = new HostSessionListCache(gateway({ dispatch: dispatchFallback }))

          const failingEmpty = cacheFallback.get({ args: {} }, new AbortController().signal)
          const resolvedAfterFallback = cacheFallback.resolveWorkspaceRoot('s-strict', new AbortController().signal)
          expect(dispatchFallback).toHaveBeenCalledTimes(1)

          releaseEmptyErr({ ok: false, error: { code: 'gateway/arguments-invalid', message: 'Expected _request', details: {} } })
          await expect(failingEmpty).resolves.toMatchObject({ result: { ok: false } })
          await expect(resolvedAfterFallback).resolves.toBe('/workspaces/strict-fallback')
          expect(dispatchFallback).toHaveBeenCalledTimes(2)
          await cacheFallback.close()
        },
      },
      {
        name: 'lazily mints a read-only peer and disposes it while aborting active scans on close()',
        run: async () => {
          let capturedSignal!: AbortSignal
          const peerDispose = vi.fn(async () => undefined)
          const peerDispatch = vi.fn((_endpoint: string, _payload: unknown, signal: AbortSignal) => {
            capturedSignal = signal
            return new Promise<TypertRpcResult>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
            })
          })
          const peer = gateway({ dispatch: peerDispatch, dispose: peerDispose })
          const createPeer = vi.fn(() => peer)
          const root = gateway({ createPeer })
          const cache = new HostSessionListCache(root)

          expect(createPeer).not.toHaveBeenCalled()
          const pending = cache.get({ args: {} }, new AbortController().signal)
          expect(createPeer).toHaveBeenCalledTimes(1)
          expect(createPeer).toHaveBeenCalledWith({ interactions: 'none' })

          await cache.close()
          expect(capturedSignal.aborted).toBe(true)
          expect(peerDispose).toHaveBeenCalledTimes(1)
          await expect(pending).rejects.toThrow()
        },
      },
    ])
  })

  it('extends shared scan timeout for late coalesced waiters and falls back to a fresh scan after the lifetime cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    try {
      // Scenario 1: t=0s scan takes 62s; t=59s waiter coalesces; t=60s first times out; t=62s second succeeds.
      let scanSignal!: AbortSignal
      const dispatch = vi.fn((_endpoint: string, _payload: unknown, signal: AbortSignal) => {
        scanSignal = signal
        return new Promise<TypertRpcResult>((resolve, reject) => {
          const done = setTimeout(() => {
            resolve({ ok: true, value: { items: [{ sessionId: 's-late', cwd: '/workspaces/late' }] } })
          }, 62_000)
          signal.addEventListener('abort', () => {
            clearTimeout(done)
            reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      })
      const cache = new HostSessionListCache(gateway({ dispatch }))

      const firstOutcome = cache.get({ args: { _request: {} } }, new AbortController().signal).then(
        result => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      )

      await vi.advanceTimersByTimeAsync(59_000)
      const secondPromise = cache.get({ args: { _request: {} } }, new AbortController().signal)
      expect(dispatch).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(await firstOutcome).toMatchObject({ ok: false, error: { name: 'TimeoutError' } })
      expect(scanSignal.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(2_000)
      await expect(secondPromise).resolves.toMatchObject({
        cache: 'coalesced',
        result: { ok: true, value: { items: [{ sessionId: 's-late', cwd: '/workspaces/late' }] } },
      })
      expect(dispatch).toHaveBeenCalledTimes(1)
      await cache.close()

      // Scenario 2: hung first scan is extended to 120s lifetime cap while late waiter at t=115s falls back to a fresh scan.
      let attempt = 0
      const capDispatch = vi.fn((_endpoint: string, _payload: unknown, signal: AbortSignal) => {
        attempt += 1
        const currentAttempt = attempt
        return new Promise<TypertRpcResult>((resolve, reject) => {
          if (currentAttempt === 1) {
            signal.addEventListener('abort', () => {
              reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
            }, { once: true })
            return
          }
          const done = setTimeout(() => {
            resolve({ ok: true, value: { items: [{ sessionId: 's-recovered', cwd: '/workspaces/recovered' }] } })
          }, 5_000)
          signal.addEventListener('abort', () => {
            clearTimeout(done)
            reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      })
      const capCache = new HostSessionListCache(gateway({ dispatch: capDispatch }))

      const hungOutcome = capCache.get({ args: { _request: {} } }, new AbortController().signal).then(
        result => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      )

      // At t=55s, a second waiter extends the shared scan deadline to t=115s.
      await vi.advanceTimersByTimeAsync(55_000)
      const midOutcome = capCache.get({ args: { _request: {} } }, new AbortController().signal).then(
        result => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      expect(capDispatch).toHaveBeenCalledTimes(1)

      // At t=60s, hungOutcome hits its personal 60s budget while midOutcome keeps the shared scan alive.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await hungOutcome).toMatchObject({ ok: false, error: { name: 'TimeoutError' } })

      // At t=110s, lateWaiter joins and extends the shared scan deadline to the 2x lifetime cap (t=120s).
      await vi.advanceTimersByTimeAsync(50_000)
      const lateWaiter = capCache.get({ args: { _request: {} } }, new AbortController().signal)
      expect(capDispatch).toHaveBeenCalledTimes(1)

      // At t=115s, midOutcome hits its personal 60s budget while lateWaiter keeps waiting until the 120s cap.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await midOutcome).toMatchObject({ ok: false, error: { name: 'TimeoutError' } })

      // At t=120s, the hung scan hits the 120s lifetime cap and aborts; lateWaiter falls back to attempt 2.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(capDispatch).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(5_000)
      await expect(lateWaiter).resolves.toMatchObject({
        cache: 'miss',
        result: { ok: true, value: { items: [{ sessionId: 's-recovered', cwd: '/workspaces/recovered' }] } },
      })
      await capCache.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('excludes archivedSessionIds and subagent descendants for active filter while defaulting omitted archivedFilter to all (title-only archived), serving archived/all from one shared scan, and prioritizing active rows under 2048 budget', async () => {
    await runScenarios([
      {
        name: 'filters archivedSessionIds and subagent descendants, keeps independent forks, shares single scan, strips archived projections, and restores full projections on unarchive',
        run: async () => {
          let archivedIds: string[] = ['arch-1']
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => ({
            ok: true,
            value: {
              items: [
                {
                  sessionId: 'active-1',
                  updatedAt: 100,
                  cwd: '/ws/active',
                  projections: {
                    asOfSeq: 12,
                    values: {
                      title: 'Active Title',
                      summary: 'Active Summary',
                      turnOutline: [{ turn: 1 }],
                      tokenUsage: { total: 42 },
                    },
                  },
                },
                {
                  sessionId: 'arch-1',
                  updatedAt: 90,
                  cwd: '/ws/arch',
                  projections: {
                    kind: 'cached',
                    asOfSeq: 8,
                    values: {
                      title: 'Archived Title',
                      summary: 'Archived Heavy Summary',
                      turnOutline: [{ turn: 1 }, { turn: 2 }],
                      inbox: { items: ['x'] },
                      tokenUsage: { total: 999 },
                      sessionStats: { turns: 5 },
                    },
                  },
                },
                {
                  sessionId: 'arch-1-sub',
                  parentSessionId: 'arch-1',
                  origin: 'subagent',
                  updatedAt: 95,
                  cwd: '/ws/arch',
                  projections: {
                    kind: 'sequenced',
                    asOfSeq: 3,
                    values: {
                      sessionTitle: 'Subagent Title',
                      turnOutline: [{ turn: 1 }],
                    },
                  },
                },
                { sessionId: 'arch-1-sub-child', parentSessionId: 'arch-1-sub', origin: 'subagent', updatedAt: 96, cwd: '/ws/arch' },
                {
                  sessionId: 'fork-from-arch',
                  parentSessionId: 'arch-1',
                  updatedAt: 98,
                  cwd: '/ws/fork',
                  projections: {
                    asOfSeq: 5,
                    values: {
                      title: 'Fork Title',
                      summary: 'Fork Summary',
                    },
                  },
                },
                { sessionId: 'fork-sub', parentSessionId: 'fork-from-arch', origin: 'subagent', updatedAt: 99, cwd: '/ws/fork' },
              ],
            },
          }))
          const cache = new HostSessionListCache(
            gateway({ dispatch }),
            { readArchivedSessionIds: () => archivedIds },
          )

          try {
            const active = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'active')
            expect(active.cache).toBe('miss')
            expect(active.scannedCount).toBe(6)
            expect(active.returnedCount).toBe(3)
            const activeItems = (active.result as { ok: true; value: { items: Array<Record<string, unknown>> } }).value.items
            expect(activeItems.map(item => item.sessionId)).toEqual([
              'active-1',
              'fork-from-arch',
              'fork-sub',
            ])
            expect(activeItems[0]).toMatchObject({
              sessionId: 'active-1',
              title: 'Active Title',
              projections: { asOfSeq: 12, values: { title: 'Active Title', summary: 'Active Summary', turnOutline: [{ turn: 1 }], tokenUsage: { total: 42 } } },
            })
            expect(activeItems[1]).toMatchObject({
              sessionId: 'fork-from-arch',
              title: 'Fork Title',
              projections: { asOfSeq: 5, values: { title: 'Fork Title', summary: 'Fork Summary' } },
            })

            // Archived & all views reuse the single Host scan and strip archived rows to title-only projections.
            const archived = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'archived')
            expect(archived.cache).toBe('hit')
            expect(archived.scannedCount).toBe(6)
            expect(archived.returnedCount).toBe(1)
            expect(archived.result).toEqual({
              ok: true,
              value: {
                items: [
                  {
                    sessionId: 'arch-1',
                    title: 'Archived Title',
                    updatedAt: 90,
                    cwd: '/ws/arch',
                    projections: { kind: 'cached', asOfSeq: 8, values: { title: 'Archived Title' } },
                  },
                ],
              },
            })

            const all = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'all')
            expect(all.cache).toBe('hit')
            expect(all.scannedCount).toBe(6)
            expect(all.returnedCount).toBe(6)
            const omittedDefault = await cache.get({ args: { _request: {} } }, new AbortController().signal)
            expect(omittedDefault.cache).toBe('hit')
            expect(omittedDefault.result).toEqual(all.result)
            const allItems = (all.result as { ok: true; value: { items: Array<Record<string, unknown>> } }).value.items
            expect(allItems.find(item => item.sessionId === 'active-1')).toMatchObject({
              projections: { asOfSeq: 12, values: { title: 'Active Title', summary: 'Active Summary', turnOutline: [{ turn: 1 }], tokenUsage: { total: 42 } } },
            })
            expect(allItems.find(item => item.sessionId === 'arch-1')).toEqual({
              sessionId: 'arch-1',
              title: 'Archived Title',
              updatedAt: 90,
              cwd: '/ws/arch',
              projections: { kind: 'cached', asOfSeq: 8, values: { title: 'Archived Title' } },
            })
            expect(allItems.find(item => item.sessionId === 'arch-1-sub')).toEqual({
              sessionId: 'arch-1-sub',
              parentSessionId: 'arch-1',
              origin: 'subagent',
              title: 'Subagent Title',
              updatedAt: 95,
              cwd: '/ws/arch',
              projections: { kind: 'sequenced', asOfSeq: 3, values: { title: 'Subagent Title' } },
            })
            expect(dispatch).toHaveBeenCalledTimes(1)

            // Live updates to archivedIds take effect on subsequent cache hits, and unarchiving restores full projections without rescanning.
            archivedIds = ['arch-1', 'active-1']
            const afterArchive = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'active')
            expect(afterArchive.cache).toBe('hit')
            expect((afterArchive.result as { ok: true; value: { items: Array<{ sessionId: string }> } }).value.items.map(item => item.sessionId)).toEqual([
              'fork-from-arch',
              'fork-sub',
            ])
            archivedIds = ['active-1']
            const afterUnarchive = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'active')
            expect(afterUnarchive.cache).toBe('hit')
            const restoredArch = (afterUnarchive.result as { ok: true; value: { items: Array<Record<string, unknown>> } }).value.items.find(item => item.sessionId === 'arch-1')
            expect(restoredArch).toMatchObject({
              sessionId: 'arch-1',
              projections: {
                kind: 'cached',
                asOfSeq: 8,
                values: {
                  title: 'Archived Title',
                  summary: 'Archived Heavy Summary',
                  turnOutline: [{ turn: 1 }, { turn: 2 }],
                  tokenUsage: { total: 999 },
                },
              },
            })
            expect(dispatch).toHaveBeenCalledTimes(1)

            // Archived sessions remain resolvable for workspace root checks.
            await expect(cache.resolveWorkspaceRoot('arch-1', new AbortController().signal)).resolves.toBe('/ws/arch')
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'degrades safely when readArchivedSessionIds throws or returns undefined',
        run: async () => {
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => ({
            ok: true,
            value: { items: [{ sessionId: 's1', updatedAt: 10 }, { sessionId: 's2', updatedAt: 20 }] },
          }))
          const throwingCache = new HostSessionListCache(gateway({ dispatch }), {
            readArchivedSessionIds: () => { throw new Error('Service.init not ready') },
          })
          try {
            const active = await throwingCache.get({ args: { _request: {} } }, new AbortController().signal, 'active')
            expect(active.returnedCount).toBe(2)
            const archived = await throwingCache.get({ args: { _request: {} } }, new AbortController().signal, 'archived')
            expect(archived.returnedCount).toBe(0)
          } finally {
            await throwingCache.close()
          }
        },
      },
      {
        name: 'excludes archived sessions before applying the 2048 row budget and keeps active roots ahead of newer archived rows in all mode',
        run: async () => {
          const archivedIds = Array.from({ length: 2_100 }, (_, i) => `arch-${i}`)
          const items = [
            ...archivedIds.map((id, i) => ({ sessionId: id, updatedAt: 10_000 + i })),
            { sessionId: 'active-old', updatedAt: 1 },
          ]
          const cache = new HostSessionListCache(
            gateway({ dispatch: async () => ({ ok: true, value: { items } }) }),
            { readArchivedSessionIds: () => archivedIds },
          )
          try {
            const active = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'active')
            expect(active.scannedCount).toBe(2_101)
            expect(active.returnedCount).toBe(1)
            expect((active.result as { ok: true; value: { items: Array<{ sessionId: string }> } }).value.items.map(item => item.sessionId)).toEqual([
              'active-old',
            ])

            const all = await cache.get({ args: { _request: {} } }, new AbortController().signal, 'all')
            expect(all.returnedCount).toBe(2_048)
            const allIds = (all.result as { ok: true; value: { items: Array<{ sessionId: string }> } }).value.items.map(item => item.sessionId)
            expect(allIds[0]).toBe('active-old')
            expect(allIds[1]).toBe('arch-2099')
          } finally {
            await cache.close()
          }
        },
      },
    ])
  })

  it('keeps durable workspace roots across TTL expiry and metadata invalidation, coalesces invalidated active scans, evicts removals, and aborts orphaned superseded scans (#1287)', async () => {
    await runScenarios([
      {
        name: 'workspace roots survive TTL expiry and metadata invalidate while session/list refreshes normally',
        run: async () => {
          let now = 1_000
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => ({
            ok: true,
            value: { items: [{ sessionId: 's1', cwd: '/ws/one', updatedAt: now }] },
          }))
          const cache = new HostSessionListCache(gateway({ dispatch }), { ttlMs: 30_000, now: () => now })
          try {
            await cache.get({ args: { _request: {} } }, new AbortController().signal)
            expect(dispatch).toHaveBeenCalledTimes(1)

            // Past 30s TTL + repeated metadata invalidations (session/prompt, api-session/status, etc.)
            now += 120_000
            cache.invalidate()
            cache.invalidate()
            await expect(cache.resolveWorkspaceRoot('s1', new AbortController().signal)).resolves.toBe('/ws/one')
            expect(dispatch).toHaveBeenCalledTimes(1)

            // session/list itself still refreshes metadata on miss.
            const refreshed = await cache.get({ args: { _request: {} } }, new AbortController().signal)
            expect(refreshed.cache).toBe('miss')
            expect(dispatch).toHaveBeenCalledTimes(2)
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'resolveWorkspaceRoot coalesces onto an already-running scan even after metadata invalidate, and rescans once only if a newly created session is absent',
        run: async () => {
          let call = 0
          let releaseFirst!: (value: TypertRpcResult) => void
          const dispatch = vi.fn(() => {
            call += 1
            if (call === 1) return new Promise<TypertRpcResult>(resolve => { releaseFirst = resolve })
            return Promise.resolve({
              ok: true as const,
              value: {
                items: [
                  { sessionId: 's1', cwd: '/ws/one' },
                  { sessionId: 's-new', cwd: '/ws/new' },
                ],
              },
            })
          })
          const cache = new HostSessionListCache(gateway({ dispatch }))
          try {
            const listPromise = cache.get({ args: { _request: {} } }, new AbortController().signal)
            expect(dispatch).toHaveBeenCalledTimes(1)

            // Metadata invalidation clears inFlight, but activeScans still holds scan #1.
            cache.invalidate()
            const existingRootPromise = cache.resolveWorkspaceRoot('s1', new AbortController().signal)
            const newRootPromise = cache.resolveWorkspaceRoot('s-new', new AbortController().signal)
            // Neither workspace lookup spawned a second overlapping scan while scan #1 is running.
            expect(dispatch).toHaveBeenCalledTimes(1)

            releaseFirst({ ok: true, value: { items: [{ sessionId: 's1', cwd: '/ws/one' }] } })
            await expect(listPromise).resolves.toMatchObject({ cache: 'miss' })
            await expect(existingRootPromise).resolves.toBe('/ws/one')
            // s-new was absent from the invalidated scan #1, so it performs one fresh scan #2.
            await expect(newRootPromise).resolves.toBe('/ws/new')
            expect(dispatch).toHaveBeenCalledTimes(2)
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'evicts removed sessions, clears roots on workspace/delete, blocks pre-removal scans from resurrecting deleted roots, and prunes stale roots on fresh complete scans',
        run: async () => {
          let call = 0
          let releaseFirst!: (value: TypertRpcResult) => void
          const dispatch = vi.fn(() => {
            call += 1
            if (call === 1) return new Promise<TypertRpcResult>(resolve => { releaseFirst = resolve })
            if (call === 2) {
              return Promise.resolve({
                ok: true as const,
                value: { items: [{ sessionId: 's-keep', cwd: '/ws/keep' }] },
              })
            }
            return Promise.resolve({ ok: true as const, value: { items: [] } })
          })
          const cache = new HostSessionListCache(gateway({ dispatch }))
          try {
            // Seed s-removed and s-keep via live event warming + prototype-safe guard check.
            cache.recordWorkspaceRoot('s-removed', '/ws/removed')
            cache.recordWorkspaceRoot('s-keep', '/ws/keep')
            cache.recordWorkspaceRoot('constructor', '/ws/proto-safe')
            cache.recordWorkspaceRoot('', '/ws/ignored')
            await expect(cache.resolveWorkspaceRoot('constructor', new AbortController().signal)).resolves.toBe('/ws/proto-safe')
            expect(dispatch).toHaveBeenCalledTimes(0)

            // Start scan #1 before s-removed is deleted.
            const firstList = cache.get({ args: { _request: {} } }, new AbortController().signal)
            expect(dispatch).toHaveBeenCalledTimes(1)

            // Delete s-removed while scan #1 is still in flight.
            cache.invalidate({ removedSessionId: 's-removed' })
            releaseFirst({
              ok: true,
              value: {
                items: [
                  { sessionId: 's-removed', cwd: '/ws/removed' },
                  { sessionId: 's-keep', cwd: '/ws/keep' },
                ],
              },
            })
            await firstList

            // s-keep remains warm; s-removed was NOT resurrected and falls back to scan #2 (returning undefined).
            await expect(cache.resolveWorkspaceRoot('s-keep', new AbortController().signal)).resolves.toBe('/ws/keep')
            expect(dispatch).toHaveBeenCalledTimes(1)
            await expect(cache.resolveWorkspaceRoot('s-removed', new AbortController().signal)).resolves.toBeUndefined()
            expect(dispatch).toHaveBeenCalledTimes(2)

            // Fresh complete scan #2 pruned 'constructor' because it was absent from the complete list.
            await expect(cache.resolveWorkspaceRoot('constructor', new AbortController().signal)).resolves.toBeUndefined()
            expect(dispatch).toHaveBeenCalledTimes(3)

            // clearWorkspaceRoots (workspace/delete) evicts s-keep immediately.
            cache.recordWorkspaceRoot('s-keep', '/ws/keep')
            cache.invalidate({ clearWorkspaceRoots: true })
            await expect(cache.resolveWorkspaceRoot('s-keep', new AbortController().signal)).resolves.toBeUndefined()
            expect(dispatch).toHaveBeenCalledTimes(4)
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'aborts an invalidated in-flight scan once all its waiters have aborted',
        run: async () => {
          let capturedSignal!: AbortSignal
          const dispatch = vi.fn((_endpoint: string, _payload: unknown, signal: AbortSignal) => {
            capturedSignal = signal
            return new Promise<TypertRpcResult>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
            })
          })
          const cache = new HostSessionListCache(gateway({ dispatch }))
          try {
            const caller = new AbortController()
            const pending = cache.get({ args: { _request: {} } }, caller.signal)
            cache.invalidate()
            // Waiter is still attached -> must NOT abort yet.
            expect(capturedSignal.aborted).toBe(false)

            caller.abort(new DOMException('caller timed out', 'TimeoutError'))
            await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
            // Zero waiters remain on an invalidated scan -> abort immediately to free Host CPU.
            expect(capturedSignal.aborted).toBe(true)
          } finally {
            await cache.close()
          }
        },
      },
      {
        name: 'prevents older in-flight scans from overriding newer authoritative absence, newer live workspace roots, or >1024 removals',
        run: async () => {
          // Case A: newer authoritative scan #2 confirms s-gone absent before older scan #1 finishes.
          let call = 0
          let releaseOld!: (value: TypertRpcResult) => void
          let releaseNew!: (value: TypertRpcResult) => void
          const dispatchA = vi.fn(() => {
            call += 1
            if (call === 1) return new Promise<TypertRpcResult>(resolve => { releaseOld = resolve })
            if (call === 2) return new Promise<TypertRpcResult>(resolve => { releaseNew = resolve })
            return Promise.resolve({ ok: true as const, value: { items: [] } })
          })
          const cacheA = new HostSessionListCache(gateway({ dispatch: dispatchA }))
          try {
            cacheA.recordWorkspaceRoot('s-gone', '/old')
            const oldList = cacheA.get({ args: { _request: {} } }, new AbortController().signal)
            cacheA.invalidate()
            const newList = cacheA.get({ args: { _request: {} } }, new AbortController().signal)

            // Newer scan #2 finishes first and proves s-gone no longer exists.
            releaseNew({ ok: true, value: { items: [] } })
            await newList

            // Older scan #1 finishes later still carrying /old -> must not resurrect s-gone.
            releaseOld({ ok: true, value: { items: [{ sessionId: 's-gone', cwd: '/old' }] } })
            await oldList
            await expect(cacheA.resolveWorkspaceRoot('s-gone', new AbortController().signal)).resolves.toBeUndefined()
          } finally {
            await cacheA.close()
          }

          // Case B: live event records /new while an older scan carrying /old is still awaited.
          let releaseSlow!: (value: TypertRpcResult) => void
          const dispatchB = vi.fn(() => new Promise<TypertRpcResult>(resolve => { releaseSlow = resolve }))
          const cacheB = new HostSessionListCache(gateway({ dispatch: dispatchB }))
          try {
            const slowRoot = cacheB.resolveWorkspaceRoot('s-moved', new AbortController().signal)
            expect(dispatchB).toHaveBeenCalledTimes(1)

            // Newer live event records /new before the older scan completes.
            cacheB.recordWorkspaceRoot('s-moved', '/new')
            releaseSlow({ ok: true, value: { items: [{ sessionId: 's-moved', cwd: '/old' }] } })
            await expect(slowRoot).resolves.toBe('/new')
            await expect(cacheB.resolveWorkspaceRoot('s-moved', new AbortController().signal)).resolves.toBe('/new')
          } finally {
            await cacheB.close()
          }

          // Case C: single-session in-flight removal (without overflow) must not return the removed root to an awaiting resolveWorkspaceRoot.
          let cSingleCall = 0
          let releaseSingleOld!: (value: TypertRpcResult) => void
          const dispatchSingle = vi.fn(() => {
            cSingleCall += 1
            if (cSingleCall === 1) return new Promise<TypertRpcResult>(resolve => { releaseSingleOld = resolve })
            return Promise.resolve({ ok: true as const, value: { items: [] } })
          })
          const cacheSingle = new HostSessionListCache(gateway({ dispatch: dispatchSingle }))
          try {
            const singleRoot = cacheSingle.resolveWorkspaceRoot('s-removed', new AbortController().signal)
            expect(dispatchSingle).toHaveBeenCalledTimes(1)

            cacheSingle.invalidate({ removedSessionId: 's-removed' })
            releaseSingleOld({ ok: true, value: { items: [{ sessionId: 's-removed', cwd: '/ws/secret' }] } })
            await expect(singleRoot).resolves.toBeUndefined()
            await expect(cacheSingle.resolveWorkspaceRoot('s-removed', new AbortController().signal)).resolves.toBeUndefined()
          } finally {
            await cacheSingle.close()
          }

          // Case D: >1024 removals while an older scan is in flight must still fence that scan fail-closed.
          let cCall = 0
          let releaseOverflowOld!: (value: TypertRpcResult) => void
          const dispatchC = vi.fn(() => {
            cCall += 1
            if (cCall === 1) return new Promise<TypertRpcResult>(resolve => { releaseOverflowOld = resolve })
            return Promise.resolve({ ok: true as const, value: { items: [] } })
          })
          const cacheC = new HostSessionListCache(gateway({ dispatch: dispatchC }))
          try {
            const oldRoot = cacheC.resolveWorkspaceRoot('s-del-0', new AbortController().signal)
            expect(dispatchC).toHaveBeenCalledTimes(1)

            for (let i = 0; i < 1_050; i += 1) {
              cacheC.invalidate({ removedSessionId: `s-del-${i}` })
            }
            releaseOverflowOld({ ok: true, value: { items: [{ sessionId: 's-del-0', cwd: '/old' }] } })
            await expect(oldRoot).resolves.toBeUndefined()
            await expect(cacheC.resolveWorkspaceRoot('s-del-0', new AbortController().signal)).resolves.toBeUndefined()
          } finally {
            await cacheC.close()
          }
        },
      },
    ])
  })
})

function gateway(overrides: Partial<LocalTypertGateway> = {}): LocalTypertGateway {
  return {
    invoke: async () => undefined,
    dispatch: async () => ({ ok: true }),
    open: async () => (async function* () { return })(),
    failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
    supportsCarrier: true,
    ...overrides,
  }
}
