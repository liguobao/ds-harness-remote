import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultSessionListPayloadKey,
  HostSessionListCache,
  isDefaultSessionListPayload,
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
        name: 'resolves workspace roots from pre-trimmed catalog including subagents and rows beyond 2048',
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
          const dispatch = vi.fn(async (): Promise<TypertRpcResult> => ({ ok: true, value: { items: rows } }))
          const cache = new HostSessionListCache(gateway({ dispatch }))

          const list = await cache.get({ args: {} }, new AbortController().signal)
          expect(list.scannedCount).toBe(2_061)
          expect(list.returnedCount).toBe(2_048)
          expect(((list.result as { ok: true; value: { items: unknown[] } }).value).items).toHaveLength(2_048)

          await expect(cache.resolveWorkspaceRoot('root-0', new AbortController().signal)).resolves.toBe('/workspaces/root-0')
          await expect(cache.resolveWorkspaceRoot('child-1', new AbortController().signal)).resolves.toBe('/workspaces/subagent-child')
          await expect(cache.resolveWorkspaceRoot('missing', new AbortController().signal)).resolves.toBeUndefined()
          expect(dispatch).toHaveBeenCalledTimes(1)
          await cache.close()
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
