import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AcpHistoryReaderPool,
  type AcpHistoryReaderClient,
} from '../src/acp/adapters/history-reader-pool.js'
import { terminateChildProcess } from '../src/acp/adapters/process-lifecycle.js'
import type { CursorAcpInbound } from '../src/acp/adapters/cursor-process.js'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class TestPoolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'TestPoolError'
  }
}

interface FakeReader {
  client: AcpHistoryReaderClient
  ready: boolean
  emitInbound: (message: CursorAcpInbound) => void
  emitUnavailable: (code: string) => void
  startMock: ReturnType<typeof vi.fn<() => Promise<void>>>
  callMock: ReturnType<typeof vi.fn<(method: string, params: unknown, timeoutMs?: number) => Promise<unknown>>>
  respondMock: ReturnType<typeof vi.fn<(id: string | number, result: unknown) => Promise<void>>>
  respondErrorMock: ReturnType<typeof vi.fn<(id: string | number, code: number, message: string) => Promise<void>>>
  closeMock: ReturnType<typeof vi.fn<() => Promise<void>>>
}

function createFakeReader(overrides: {
  start?: () => Promise<void>
  call?: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>
  close?: () => Promise<void>
} = {}): FakeReader {
  const inbound = new Set<(message: CursorAcpInbound) => void>()
  const unavailable = new Set<(code: string) => void>()
  let ready = false

  const startMock = vi.fn<() => Promise<void>>(async () => {
    if (overrides.start) {
      await overrides.start()
    }
    ready = true
  })
  const callMock = vi.fn<(method: string, params: unknown, timeoutMs?: number) => Promise<unknown>>(async (method, params, timeoutMs) => {
    if (overrides.call) return overrides.call(method, params, timeoutMs)
    return {}
  })
  const respondMock = vi.fn<(id: string | number, result: unknown) => Promise<void>>(async () => undefined)
  const respondErrorMock = vi.fn<(id: string | number, code: number, message: string) => Promise<void>>(async () => undefined)
  const closeMock = vi.fn<() => Promise<void>>(async () => {
    ready = false
    if (overrides.close) await overrides.close()
  })

  const client: AcpHistoryReaderClient = {
    start: () => startMock(),
    isReady: () => ready,
    call: (method, params, timeoutMs) => callMock(method, params, timeoutMs),
    respond: (id, result) => respondMock(id, result),
    respondError: (id, code, message) => respondErrorMock(id, code, message),
    onInbound: handler => {
      inbound.add(handler)
      return () => inbound.delete(handler)
    },
    onUnavailable: handler => {
      unavailable.add(handler)
      return () => unavailable.delete(handler)
    },
    close: () => closeMock(),
  }

  return {
    client,
    get ready() { return ready },
    set ready(value: boolean) { ready = value },
    emitInbound: message => { for (const handler of inbound) handler(message) },
    emitUnavailable: code => {
      ready = false
      for (const handler of unavailable) handler(code)
    },
    startMock,
    callMock,
    respondMock,
    respondErrorMock,
    closeMock,
  }
}

function createPool(options: {
  readers: () => FakeReader
  isClosed?: () => boolean
  canPrewarm?: () => boolean
  awaitCloseOnReturn?: () => boolean
  onLoadConfirmed?: () => void
  onLoaded?: () => Promise<void> | void
  idleTtlMs?: number
  maxRetiring?: number
}) {
  return new AcpHistoryReaderPool<AcpHistoryReaderClient>({
    backend: () => 'claude',
    label: () => 'Claude',
    createClient: () => options.readers().client,
    isClosed: options.isClosed ?? (() => false),
    canPrewarm: options.canPrewarm ?? (() => true),
    createClosedError: () => new TestPoolError('POOL_CLOSED', 'closed'),
    createBusyError: () => new TestPoolError('POOL_BUSY', 'busy'),
    createTooLargeError: () => new TestPoolError('POOL_TOO_LARGE', 'too large'),
    createInvalidSessionError: () => new TestPoolError('POOL_INVALID_SESSION', 'invalid session'),
    awaitCloseOnReturn: options.awaitCloseOnReturn,
    onLoadConfirmed: options.onLoadConfirmed,
    onLoaded: options.onLoaded,
    idleTtlMs: options.idleTtlMs,
    maxRetiring: options.maxRetiring,
  })
}

function fakeChildProcess(overrides: {
  exitCode?: number | null
  signalCode?: NodeJS.Signals | null
  kill?: (signal?: NodeJS.Signals | number) => boolean
} = {}): ChildProcessWithoutNullStreams & { kill: ReturnType<typeof vi.fn> } {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams & { kill: ReturnType<typeof vi.fn> }
  Object.assign(child, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: overrides.exitCode ?? null,
    signalCode: overrides.signalCode ?? null,
    killed: false,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      if (overrides.kill) return overrides.kill(signal)
      return true
    }),
  })
  return child
}

afterEach(() => {
  vi.useRealTimers()
})

describe('AcpHistoryReaderPool', () => {
  it('cancels session/request_permission and rejects other inbound requests with -32601', async () => {
    let reader!: FakeReader
    const pool = createPool({
      readers: () => {
        reader = createFakeReader({
          call: async () => {
            reader.emitInbound({
              kind: 'request',
              id: 'perm-1',
              method: 'session/request_permission',
              params: { sessionId: 'ses-1', options: [] },
            })
            reader.emitInbound({
              kind: 'request',
              id: 'fs-1',
              method: 'fs/read_text_file',
              params: { path: '/etc/passwd' },
            })
            reader.emitInbound({
              kind: 'notification',
              method: 'session/update',
              params: {
                sessionId: 'ses-1',
                update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } },
              },
            })
            return { sessionId: 'ses-1' }
          },
        })
        return reader
      },
    })

    const events = await pool.read('ses-1', '/tmp')
    expect(events.length).toBeGreaterThan(0)
    expect(reader.respondMock).toHaveBeenCalledWith('perm-1', { outcome: { outcome: 'cancelled' } })
    expect(reader.respondErrorMock).toHaveBeenCalledWith('fs-1', -32601, 'History reader does not support requests.')
    await pool.close()
  })

  it('rejects session/load results with mismatched loadedId', async () => {
    const pool = createPool({
      readers: () => createFakeReader({
        call: async () => ({ sessionId: 'different-session' }),
      }),
    })

    await expect(pool.read('expected-session', '/tmp')).rejects.toMatchObject({
      code: 'POOL_INVALID_SESSION',
    })
    await pool.close()
  })

  it('caps retiring readers at 2, blocks prewarm/next read until a slot frees, and awaits retiring stops on close()', async () => {
    const closeGates = [deferred<void>(), deferred<void>(), deferred<void>()]
    const created: FakeReader[] = []
    const pool = createPool({
      readers: () => {
        const idx = created.length
        const gate = closeGates[idx] ?? deferred<void>()
        const reader = createFakeReader({
          close: () => gate.promise,
        })
        created.push(reader)
        return reader
      },
    })

    await pool.read('ses-1', '/tmp')
    await pool.read('ses-2', '/tmp')
    expect(created).toHaveLength(2)

    // With 2 readers retiring, prewarm() must not spawn a 3rd reader.
    pool.prewarm()
    expect(created).toHaveLength(2)

    // A 3rd read must wait until one retiring reader finishes closing.
    let thirdFinished = false
    const thirdRead = pool.read('ses-3', '/tmp').then(() => { thirdFinished = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(created).toHaveLength(2)
    expect(thirdFinished).toBe(false)

    closeGates[0]!.resolve()
    await thirdRead
    expect(thirdFinished).toBe(true)
    expect(created).toHaveLength(3)

    // close() must wait for all remaining retiring stops.
    let closed = false
    const closing = pool.close().then(() => { closed = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(closed).toBe(false)

    closeGates[1]!.resolve()
    closeGates[2]!.resolve()
    await closing
    expect(closed).toBe(true)
  })

  it('retires an unhealthy prewarmed reader asynchronously and falls back to a fresh reader', async () => {
    const prewarmStart = deferred<void>()
    const prewarmClose = deferred<void>()
    const created: FakeReader[] = []
    const pool = createPool({
      readers: () => {
        const idx = created.length
        const reader = idx === 0
          ? createFakeReader({
              start: () => prewarmStart.promise.then(() => { throw new Error('start failed') }),
              close: () => prewarmClose.promise,
            })
          : createFakeReader()
        created.push(reader)
        return reader
      },
    })

    pool.prewarm()
    expect(created).toHaveLength(1)

    const reading = pool.read('ses-fallback', '/tmp')
    prewarmStart.resolve()

    // Reading should succeed via the fresh 2nd reader even while the unhealthy 1st reader is still closing.
    const events = await reading
    expect(events).toEqual([])
    expect(created).toHaveLength(2)
    expect(created[0]!.closeMock).toHaveBeenCalledOnce()

    prewarmClose.resolve()
    await pool.close()
  })

  it('handles abort races before start, during prewarm readiness, and during session/load', async () => {
    // 1. Pre-aborted signal spawns nothing.
    let spawnCount = 0
    const preAbortPool = createPool({
      readers: () => {
        spawnCount++
        return createFakeReader()
      },
    })
    const preAborted = new AbortController()
    preAborted.abort(new Error('already-aborted'))
    await expect(preAbortPool.read('ses-1', '/tmp', preAborted.signal)).rejects.toThrow('already-aborted')
    expect(spawnCount).toBe(0)

    // 2. Abort while awaiting prewarmed reader readiness stops the reader immediately.
    const prewarmGate = deferred<void>()
    let prewarmReader!: FakeReader
    const prewarmPool = createPool({
      readers: () => {
        prewarmReader = createFakeReader({ start: () => prewarmGate.promise })
        return prewarmReader
      },
    })
    prewarmPool.prewarm()
    const abortDuringReady = new AbortController()
    const readDuringReady = prewarmPool.read('ses-2', '/tmp', abortDuringReady.signal)
    abortDuringReady.abort(new Error('aborted-ready'))
    prewarmGate.resolve()
    await expect(readDuringReady).rejects.toThrow('aborted-ready')
    expect(prewarmReader.closeMock).toHaveBeenCalledOnce()
    await prewarmPool.close()

    // 3. Abort during session/load stops the reader and rejects with abort reason.
    const loadGate = deferred<unknown>()
    let loadReader!: FakeReader
    const loadPool = createPool({
      readers: () => {
        loadReader = createFakeReader({
          call: () => loadGate.promise,
          close: async () => {
            loadGate.reject(new Error('reader-closed'))
          },
        })
        return loadReader
      },
    })
    const abortDuringLoad = new AbortController()
    const readDuringLoad = loadPool.read('ses-3', '/tmp', abortDuringLoad.signal)
    await vi.waitFor(() => expect(loadReader.callMock).toHaveBeenCalledOnce())
    abortDuringLoad.abort(new Error('aborted-load'))
    await expect(readDuringLoad).rejects.toThrow('aborted-load')
    expect(loadReader.closeMock).toHaveBeenCalledOnce()
    await loadPool.close()
  })

  it('awaits reader close before returning when awaitCloseOnReturn is true and enforces single-slot exclusion', async () => {
    const closeGate = deferred<void>()
    const pool = createPool({
      readers: () => createFakeReader({ close: () => closeGate.promise }),
      awaitCloseOnReturn: () => true,
    })

    let returned = false
    const reading = pool.read('ses-kimi', '/tmp').then(() => { returned = true })
    await vi.waitFor(() => expect(pool.runExclusive(async () => 'ok')).rejects.toMatchObject({ code: 'POOL_BUSY' }))
    expect(returned).toBe(false)

    closeGate.resolve()
    await reading
    expect(returned).toBe(true)

    await expect(pool.runExclusive(async () => 'exclusive-ok')).resolves.toBe('exclusive-ok')
    await pool.close()
  })

  it('invokes onLoadConfirmed before overflow checks without running onLoaded, and skips it on failure or mismatch', async () => {
    // 1. Streaming overflow where session/load still resolves: confirms load, skips onLoaded, rejects TOO_LARGE.
    const confirmedStream = vi.fn()
    const loadedStream = vi.fn()
    let streamReader!: FakeReader
    const streamPool = createPool({
      onLoadConfirmed: confirmedStream,
      onLoaded: loadedStream,
      readers: () => {
        streamReader = createFakeReader({
          call: async () => {
            for (let i = 0; i < 17; i++) {
              streamReader.emitInbound({
                kind: 'notification',
                method: 'session/update',
                params: {
                  sessionId: 'ses-stream-overflow',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(1024 * 1024) } },
                },
              })
            }
            expect(streamReader.closeMock).toHaveBeenCalledOnce()
            return { sessionId: 'ses-stream-overflow' }
          },
        })
        return streamReader
      },
    })
    await expect(streamPool.read('ses-stream-overflow', '/tmp')).rejects.toMatchObject({ code: 'POOL_TOO_LARGE' })
    expect(confirmedStream).toHaveBeenCalledOnce()
    expect(loadedStream).not.toHaveBeenCalled()
    await streamPool.close()

    // 2. Folded overflow during accumulator.finish(): confirms load, skips onLoaded, rejects TOO_LARGE.
    const confirmedFolded = vi.fn()
    const loadedFolded = vi.fn()
    let foldedReader!: FakeReader
    const foldedPool = createPool({
      onLoadConfirmed: confirmedFolded,
      onLoaded: loadedFolded,
      readers: () => {
        foldedReader = createFakeReader({
          call: async () => {
            foldedReader.emitInbound({
              kind: 'notification',
              method: 'session/update',
              params: {
                sessionId: 'ses-folded-overflow',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'y'.repeat(16 * 1024 * 1024 - 450) },
                },
              },
            })
            expect(foldedReader.closeMock).not.toHaveBeenCalled()
            return { sessionId: 'ses-folded-overflow' }
          },
        })
        return foldedReader
      },
    })
    await expect(foldedPool.read('ses-folded-overflow', '/tmp')).rejects.toMatchObject({ code: 'POOL_TOO_LARGE' })
    expect(confirmedFolded).toHaveBeenCalledOnce()
    expect(loadedFolded).not.toHaveBeenCalled()
    await foldedPool.close()

    // 3. session/load failure must not invoke onLoadConfirmed or onLoaded.
    const confirmedFail = vi.fn()
    const loadedFail = vi.fn()
    const failPool = createPool({
      onLoadConfirmed: confirmedFail,
      onLoaded: loadedFail,
      readers: () => createFakeReader({
        call: async () => { throw new Error('load-failed') },
      }),
    })
    await expect(failPool.read('ses-fail', '/tmp')).rejects.toThrow('load-failed')
    expect(confirmedFail).not.toHaveBeenCalled()
    expect(loadedFail).not.toHaveBeenCalled()
    await failPool.close()

    // 4. Mismatched sessionId must not invoke onLoadConfirmed or onLoaded.
    const confirmedMismatch = vi.fn()
    const loadedMismatch = vi.fn()
    const mismatchPool = createPool({
      onLoadConfirmed: confirmedMismatch,
      onLoaded: loadedMismatch,
      readers: () => createFakeReader({
        call: async () => ({ sessionId: 'wrong-id' }),
      }),
    })
    await expect(mismatchPool.read('ses-expected', '/tmp')).rejects.toMatchObject({ code: 'POOL_INVALID_SESSION' })
    expect(confirmedMismatch).not.toHaveBeenCalled()
    expect(loadedMismatch).not.toHaveBeenCalled()
    await mismatchPool.close()
  })
})

describe('terminateChildProcess', () => {
  it('sends SIGTERM and resolves on exit without escalating to SIGKILL', async () => {
    vi.useFakeTimers()
    const child = fakeChildProcess({
      kill: signal => {
        if (signal === 'SIGTERM') {
          Object.assign(child, { killed: true, exitCode: 0 })
          child.emit('exit', 0, null)
        }
        return true
      },
    })

    await terminateChildProcess(child, 2_000)
    await vi.advanceTimersByTimeAsync(2_500)

    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('escalates from SIGTERM to SIGKILL after graceMs when child does not exit', async () => {
    vi.useFakeTimers()
    const child = fakeChildProcess()

    let settled = false
    const terminating = terminateChildProcess(child, 2_000).then(() => { settled = true })

    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1_999)
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await terminating
    expect(settled).toBe(true)
    expect(child.kill).toHaveBeenCalledTimes(2)
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL')
  })

  it('resolves immediately for undefined, already-exited, or throwing children', async () => {
    await expect(terminateChildProcess(undefined)).resolves.toBeUndefined()

    const exited = fakeChildProcess({ exitCode: 0 })
    await terminateChildProcess(exited)
    expect(exited.kill).not.toHaveBeenCalled()

    const throwing = fakeChildProcess({
      kill: () => { throw new Error('ESRCH') },
    })
    await expect(terminateChildProcess(throwing)).resolves.toBeUndefined()
    expect(throwing.kill).toHaveBeenCalledWith('SIGTERM')
  })
})
