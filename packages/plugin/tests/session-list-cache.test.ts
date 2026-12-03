import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import {
  applyRelaySessionListBudget,
  defaultSessionListPayloadKey,
  HostSessionListCache,
  isDefaultSessionListPayload,
  measureSessionListResultBytes,
  RELAY_SESSION_LIST_BYTE_BUDGET,
} from '../src/session-list-cache.js'
import type { LocalTypertGateway, TypertRpcResult } from '../src/typert-gateway-contract.js'

describe('HostSessionListCache', () => {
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

  it('applies tiered Relay byte budgeting without polluting direct transports or workspaceRoots', async () => {
    await runScenarios([
      {
        name: 'returns Relay list unchanged when serialized size is within 512 KiB budget',
        run: async () => {
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => ({
            ok: true,
            value: {
              items: [
                {
                  sessionId: 'root-small',
                  updatedAt: 100,
                  cwd: '/repo/small',
                  projections: {
                    values: {
                      title: 'Small Session',
                      turnOutline: { steps: ['keep-me-when-under-budget'] },
                    },
                  },
                },
                {
                  sessionId: 'sub-small',
                  parentSessionId: 'root-small',
                  origin: 'subagent',
                  updatedAt: 101,
                  cwd: '/repo/sub',
                },
              ],
            },
          }))
          const cache = new HostSessionListCache(gateway({ dispatch }))
          const relayRes = await cache.get({ args: { _request: {} } }, new AbortController().signal, { transportMode: 'Relay' })
          expect(relayRes.returnedCount).toBe(2)
          expect(relayRes.returnedBytes).toBeLessThanOrEqual(RELAY_SESSION_LIST_BYTE_BUDGET)
          expect((relayRes.result as { ok: true; value: { items: Array<{ projections?: { values?: Record<string, unknown> } }> } }).value.items[0]!.projections?.values?.turnOutline).toBeDefined()
          await cache.close()
        },
      },
      {
        name: 'Tier 1 drops subagent/side rows first on Relay while keeping workspaceRoots for subagents and full list for LAN',
        run: async () => {
          const pad = 'p'.repeat(1_600)
          const items = [
            ...Array.from({ length: 100 }, (_, i) => ({
              sessionId: `root-${i}`,
              updatedAt: i,
              cwd: `/repo/root-${i}`,
              projections: { values: { title: `Root ${i}`, summary: pad.slice(0, 400) } },
            })),
            ...Array.from({ length: 300 }, (_, i) => ({
              sessionId: `sub-${i}`,
              parentSessionId: 'root-0',
              origin: 'subagent',
              updatedAt: 1_000 + i,
              cwd: `/repo/sub-${i}`,
              projections: { values: { summary: pad } },
            })),
          ]
          const cache = new HostSessionListCache(gateway({
            dispatch: async () => ({ ok: true, value: { items } }),
          }))
          const [relayRes, lanRes] = await Promise.all([
            cache.get({ args: { _request: {} } }, new AbortController().signal, { transportMode: 'Relay' }),
            cache.get({ args: { _request: {} } }, new AbortController().signal, { transportMode: 'LAN' }),
          ])
          expect(relayRes.scannedCount).toBe(400)
          expect(relayRes.returnedCount).toBe(100)
          expect(relayRes.returnedBytes).toBeLessThanOrEqual(RELAY_SESSION_LIST_BYTE_BUDGET)
          // Tier 1 kept summary on root rows because dropping subagents alone brought size <= 512 KiB
          expect((relayRes.result as { ok: true; value: { items: Array<{ projections?: { values?: Record<string, unknown> } }> } }).value.items[0]!.projections?.values?.summary).toBeDefined()
          // Concurrent LAN reader receives all 400 rows unpolluted
          expect(lanRes.returnedCount).toBe(400)
          // Subsequent Relay hit reuses cached relayView
          const relayHit = await cache.get({ args: { _request: {} } }, new AbortController().signal, { transportMode: 'Relay' })
          expect(relayHit.cache).toBe('hit')
          expect(relayHit.result).toBe(relayRes.result)
          // workspaceRoots still resolves trimmed subagent
          await expect(cache.resolveWorkspaceRoot('sub-299', new AbortController().signal)).resolves.toBe('/repo/sub-299')
          await cache.close()
        },
      },
      {
        name: 'Tier 2 strips bulky detail projections and oversized compact keys while keeping all root sessions and lifted title',
        run: async () => {
          const bigDetail = 'd'.repeat(2_000)
          const bigCompact = 'm'.repeat(5 * 1024)
          const items = Array.from({ length: 400 }, (_, i) => ({
            sessionId: `root-${i}`,
            updatedAt: i,
            cwd: `/repo/root-${i}`,
            projections: {
              values: {
                title: `Session ${i}`,
                turnOutline: { raw: bigDetail },
                inbox: { text: bigDetail },
                summary: bigDetail,
                metadata: bigDetail,
                thirdPartyCustom: bigDetail,
                sessionStats: i === 0 ? bigCompact : { turns: 3 },
                modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
              },
            },
          }))
          const cache = new HostSessionListCache(gateway({
            dispatch: async () => ({ ok: true, value: { items } }),
          }))
          const relayRes = await cache.get({ args: { _request: {} } }, new AbortController().signal, { transportMode: 'Relay' })
          expect(relayRes.returnedCount).toBe(400)
          expect(relayRes.returnedBytes).toBeLessThanOrEqual(RELAY_SESSION_LIST_BYTE_BUDGET)
          const rows = (relayRes.result as { ok: true; value: { items: Array<{ title?: string; projections?: { values?: Record<string, unknown> } }> } }).value.items
          expect(rows[0]!.title).toBe('Session 0')
          expect(rows[0]!.projections?.values?.turnOutline).toBeUndefined()
          expect(rows[0]!.projections?.values?.summary).toBeUndefined()
          expect(rows[0]!.projections?.values?.thirdPartyCustom).toBeUndefined()
          expect(rows[0]!.projections?.values?.sessionStats).toBeUndefined()
          expect(rows[0]!.projections?.values?.modelSelection).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
          expect(rows[1]!.projections?.values?.sessionStats).toEqual({ turns: 3 })
          await cache.close()
        },
      },
      {
        name: 'Tier 3 prioritizes running sessions then updatedAt descending within byte budget and keeps at least one row',
        run: async () => {
          const longTitle = 't'.repeat(1_024)
          const items = Array.from({ length: 700 }, (_, i) => ({
            sessionId: `root-${i}`,
            updatedAt: i,
            running: i === 5,
            cwd: `/repo/root-${i}`,
            projections: { values: { title: `${i}-${longTitle}` } },
          }))
          const raw: TypertRpcResult = { ok: true, value: { items } }
          const budgeted = applyRelaySessionListBudget(raw, RELAY_SESSION_LIST_BYTE_BUDGET)
          expect(measureSessionListResultBytes(budgeted)).toBeLessThanOrEqual(RELAY_SESSION_LIST_BYTE_BUDGET)
          const kept = (budgeted as { ok: true; value: { items: Array<{ sessionId: string }> } }).value.items
          expect(kept.length).toBeGreaterThan(0)
          expect(kept.length).toBeLessThan(700)
          expect(kept[0]!.sessionId).toBe('root-5')
          expect(kept[1]!.sessionId).toBe('root-699')

          // Even if a single row exceeds maxBytes, keep at least 1 row
          const singleHuge = applyRelaySessionListBudget({
            ok: true,
            value: { items: [{ sessionId: 'huge-1', updatedAt: 1, title: 'x'.repeat(2_000) }] },
          }, 512)
          expect((singleHuge as { ok: true; value: { items: unknown[] } }).value.items).toHaveLength(1)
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
