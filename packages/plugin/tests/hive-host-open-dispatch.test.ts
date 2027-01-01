import { describe, expect, it, vi } from 'vitest'
import { HiveHost } from '../src/hive/host.js'
import { archivedCodexPrefix } from '../src/hive/codex-observers.js'
import type { DshCarrier } from '../src/hive/dsh.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const envelope = (request: unknown) => ({ args: { request } })

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHost(opts: { withDsh?: boolean } = {}) {
  const codex = {
    call: vi.fn(),
    respond: vi.fn(),
    openStream: vi.fn(),
    closeStream: vi.fn(),
  }
  const acp = {
    hasStreamFor: vi.fn(() => false),
    call: vi.fn(),
    callHive: vi.fn(),
    respond: vi.fn(),
    openStream: vi.fn(),
    closeStream: vi.fn(),
  }
  const dsh: DshCarrier | undefined = opts.withDsh
    ? {
        bridge: { call: vi.fn() },
        gateway: { open: vi.fn() },
      }
    : undefined
  const hive = new HiveHost(codex, () => true, acp, () => ['claude'], dsh)
  return { hive, codex, acp, dsh }
}

describe('HiveHost open & dispatch collaborator contracts', () => {
  it('rejects unsupported resume targets and ambiguous default workspaces across backends', async () => {
    const { hive, codex, acp } = createHost({ withDsh: true })

    await runScenarios([
      {
        name: 'dsh resume rejected without calling carrier',
        run: async () => {
          const res = await hive.call(envelope({
            op: 'open',
            backend: 'dsh',
            feed: true,
            target: { kind: 'resume', sessionId: 's-1' },
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'failed' } })
        },
      },
      {
        name: 'archived codex resume rejected as history-only',
        run: async () => {
          const res = await hive.call(envelope({
            op: 'open',
            backend: 'codex',
            feed: true,
            target: { kind: 'resume', sessionId: archivedCodexPrefix + 'thread-1' },
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'failed' } })
          expect(codex.call).not.toHaveBeenCalled()
        },
      },
      {
        name: 'acp create with multiple workspaces asks to choose workspace',
        run: async () => {
          acp.call.mockResolvedValueOnce([{ path: '/a' }, { path: '/b' }])
          const res = await hive.call(envelope({
            op: 'open',
            backend: 'claude',
            feed: true,
            target: { kind: 'create' },
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'choose-workspace' } })
          expect(acp.callHive).not.toHaveBeenCalled()
        },
      },
      {
        name: 'codex create with nextCursor asks to choose workspace',
        run: async () => {
          codex.call.mockResolvedValueOnce({ data: [{ roots: [{ path: '/only' }] }], nextCursor: 'next' })
          const res = await hive.call(envelope({
            op: 'open',
            backend: 'codex',
            feed: true,
            target: { kind: 'create' },
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'choose-workspace' } })
        },
      },
    ])
  })

  it('rolls back stream open failures and releases the opening lock for subsequent opens', async () => {
    const { hive, codex, acp } = createHost()

    codex.call.mockResolvedValueOnce({ thread: { id: 'thr-fail', cwd: '/repo' } })
    codex.openStream.mockRejectedValueOnce(new Error('stream-boom'))

    const failedCodex = await hive.call(envelope({
      op: 'open',
      backend: 'codex',
      feed: true,
      target: { kind: 'create', cwd: '/repo' },
    }))
    expect(failedCodex).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(codex.closeStream).toHaveBeenCalledTimes(1)

    acp.callHive
      .mockResolvedValueOnce({ sessionId: 'acp-fail' })
      .mockResolvedValueOnce({ currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] })
    acp.openStream.mockRejectedValueOnce(new Error('acp-stream-boom'))

    const failedAcp = await hive.call(envelope({
      op: 'open',
      backend: 'claude',
      feed: true,
      target: { kind: 'create', cwd: '/repo' },
    }))
    expect(failedAcp).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(acp.closeStream).toHaveBeenCalledTimes(1)

    // Subsequent open succeeds, proving neither the opening lock nor streams leaked.
    codex.call.mockResolvedValueOnce({ thread: { id: 'thr-ok', cwd: '/repo' } })
    const ok = await hive.call(envelope({
      op: 'open',
      backend: 'codex',
      feed: true,
      target: { kind: 'create', cwd: '/repo' },
    }))
    expect(ok).toMatchObject({ ok: true, result: { key: 'codex/thr-ok', cwd: '/repo' } })
  })

  it('guards concurrent opens and aborts cleanly when closed mid-open', async () => {
    const { hive, codex } = createHost()
    const pendingStart = createDeferred<{ thread: { id: string; cwd: string } }>()
    codex.call.mockReturnValueOnce(pendingStart.promise)

    const first = hive.call(envelope({
      op: 'open',
      backend: 'codex',
      feed: true,
      target: { kind: 'create', cwd: '/repo' },
    }))
    const second = await hive.call(envelope({
      op: 'open',
      backend: 'codex',
      feed: true,
      target: { kind: 'create', cwd: '/repo' },
    }))
    expect(second).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(codex.call).toHaveBeenCalledTimes(1)

    hive.close()
    pendingStart.resolve({ thread: { id: 'thr-late', cwd: '/repo' } })
    expect(await first).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(codex.openStream).not.toHaveBeenCalled()
  })

  it('rejects resume workspace mismatch on an already-live session', async () => {
    const { hive, codex } = createHost()
    codex.call.mockResolvedValueOnce({ thread: { id: 'thr-live', cwd: '/repo-a' } })
    const opened = await hive.call(envelope({
      op: 'open',
      backend: 'codex',
      feed: true,
      target: { kind: 'create', cwd: '/repo-a' },
    }))
    expect(opened.ok).toBe(true)

    const mismatch = await hive.call(envelope({
      op: 'open',
      backend: 'codex',
      feed: true,
      target: { kind: 'resume', sessionId: 'thr-live', cwd: '/repo-b' },
    }))
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'failed' } })
  })

  it('rejects unknown/malformed operations and closed/non-live dispatches without leaking caller input', async () => {
    const { hive, codex, acp } = createHost({ withDsh: true })

    await runScenarios([
      {
        name: 'unknown op never echoes caller op name',
        run: async () => {
          const res = await hive.call(envelope({ op: 'secret-admin-op', secretKey: 'leak-me' }))
          expect(res).toMatchObject({ ok: false, error: { code: 'unsupported' } })
          if (!res.ok) {
            expect(res.error.message).toContain('[unknown.request/')
            expect(res.error.message).not.toContain('secret-admin-op')
            expect(res.error.message).not.toContain('leak-me')
          }
        },
      },
      {
        name: 'submit with unrecognized images key returns text-only hint',
        run: async () => {
          const res = await hive.call(envelope({
            op: 'submit',
            key: 'codex/t1',
            input: { text: 'hi', clientMessageId: 'm1' },
            images: ['data:image/png;base64,AA=='],
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'unsupported' } })
          if (!res.ok) expect(res.error.message).toContain('Only text messages are supported here.')
        },
      },
      {
        name: 'open missing feed flag rejected with reconnect hint',
        run: async () => {
          const res = await hive.call(envelope({
            op: 'open',
            backend: 'codex',
            target: { kind: 'create', cwd: '/repo' },
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'unsupported' } })
          if (!res.ok) expect(res.error.message).toContain('[open.feed/')
        },
      },
      {
        name: 'preview on dsh rejected',
        run: async () => {
          const res = await hive.call(envelope({
            op: 'preview',
            backend: 'dsh',
            sessionId: 's1',
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'failed' } })
        },
      },
      {
        name: 'attach on non-live session returns not-live',
        run: async () => {
          const res = await hive.call(envelope({
            op: 'attach',
            key: 'codex/missing',
            feed: true,
          }))
          expect(res).toMatchObject({ ok: false, error: { code: 'not-live' } })
        },
      },
      {
        name: 'submit/cancel/close on non-live session return failed',
        run: async () => {
          expect(await hive.call(envelope({
            op: 'submit',
            key: 'codex/missing',
            input: { text: 'hi', clientMessageId: 'c1' },
          }))).toMatchObject({ ok: false, error: { code: 'failed' } })
          expect(await hive.call(envelope({ op: 'cancel', key: 'codex/missing' }))).toMatchObject({
            ok: false, error: { code: 'failed' },
          })
          expect(await hive.call(envelope({ op: 'close', key: 'codex/missing' }))).toMatchObject({
            ok: false, error: { code: 'failed' },
          })
        },
      },
      {
        name: 'room-open rejects unknown seat in first or unused mode entry',
        run: async () => {
          expect(await hive.call(envelope({
            op: 'room-open',
            agents: ['codex'],
            first: ['claude'],
            text: 'hello',
          }))).toMatchObject({ ok: false, error: { code: 'failed' } })
          expect(await hive.call(envelope({
            op: 'room-open',
            agents: ['codex'],
            modes: { claude: 'default' },
            text: 'hello',
          }))).toMatchObject({ ok: false, error: { code: 'unsupported' } })
        },
      },
    ])

    expect(codex.call).not.toHaveBeenCalled()
    expect(acp.call).not.toHaveBeenCalled()

    hive.close()
    expect(await hive.call(envelope({ op: 'list' }))).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(await hive.call(envelope({ op: 'sessions', backend: 'codex' }))).toMatchObject({ ok: false, error: { code: 'failed' } })
  })
})
