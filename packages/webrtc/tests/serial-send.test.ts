import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { SerialSend } from '../src/serial-send.js'
import { paceRelayFragments, RelaySendPacer, waitForRelayCapacity } from '../src/websocket-backpressure.js'

describe('Relay backpressure and ordered encrypted sending', () => {
  it('serializes concurrent sends and bounds pending bytes', async () => {
    const queue = new SerialSend(); const seen: number[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const first = queue.run(5 * 1024 * 1024, async () => { seen.push(1); await gate; seen.push(2) })
    const second = queue.run(1, async () => { seen.push(3) })
    await expect(queue.run(4 * 1024 * 1024, async () => {})).rejects.toThrow(/limit/)
    await Promise.resolve(); expect(seen).toEqual([1])
    release(); await Promise.all([first, second]); expect(seen).toEqual([1, 2, 3])
  })

  it('admits a single upstream head only after the shared byte budget has drained', async () => {
    const queue = new SerialSend({ maxBytes: 8_000 })
    const signal = new AbortController().signal
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const active = queue.run(3_000, async () => { order.push('active'); await gate })
    await Promise.resolve()
    const history = queue.run(2_500, async () => { order.push('history') })
    const head = queue.runWhenAvailable(3_500, async () => { order.push('list') }, signal)
    await expect(queue.runWhenAvailable(10, async () => {}, signal)).rejects.toThrow(/limit/)
    await expect(queue.run(3_500, async () => {})).rejects.toThrow(/limit/)
    const ping = queue.run(64, async () => { order.push('ping') }, 'high')
    expect(order).toEqual(['active'])
    release()
    await Promise.all([active, history, head, ping])
    expect(order).toEqual(['active', 'ping', 'history', 'list'])
  })

  it('leaves two control slots and 8 KiB when a directory joins a busy sender without raising its limits', async () => {
    const kib = 1024
    await runScenarios([
      { name: 'byte bound', maxBytes: 64 * kib, maxCount: 8 },
      { name: 'count bound', maxBytes: 128 * kib, maxCount: 4 },
    ].map(({ name, maxBytes, maxCount }) => ({ name, run: async () => {
      const queue = new SerialSend({ maxBytes, maxCount })
      const order: string[] = []
      let start!: () => void
      let finish!: () => void
      const firstGate = new Promise<void>(resolve => { start = resolve })
      const secondGate = new Promise<void>(resolve => { finish = resolve })
      const first = queue.run(8 * kib, async () => { await firstGate })
      await Promise.resolve()
      const active = queue.run(24 * kib, async () => { await secondGate })
      const head = queue.runWhenAvailable(32 * kib, async () => { order.push('list') }, new AbortController().signal)
      const controls = () => Promise.all([
        queue.run(kib, async () => { order.push('heartbeat') }, 'high'),
        queue.run(7 * kib, async () => { order.push('rate-limited') }, 'high'),
      ])
      // The directory fits the raw limit but admitting it now would crowd out controls.
      const before = controls()
      start()
      await Promise.all([first, before])
      // The 24 KiB send is active, and the 32 KiB head has just been admitted.
      const after = controls()
      const excess = queue.run(1, async () => {}, 'high')
      finish()
      await expect(excess).rejects.toThrow(/limit/)
      await Promise.all([active, head, after])
      expect(order).toEqual(['heartbeat', 'rate-limited', 'heartbeat', 'rate-limited', 'list'])
    } })))
  })

  it('cancels a deferred head on close and releases a count reservation after a rejected send', async () => {
    const queue = new SerialSend({ maxBytes: 100, maxCount: 1 })
    const controller = new AbortController()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const active = queue.run(1, async () => { await gate; throw new Error('failed') })
    const cancelled = vi.fn(async () => {})
    const waiting = queue.runWhenAvailable(1, cancelled, controller.signal)
    controller.abort(new Error('closed'))
    await expect(waiting).rejects.toThrow('closed')
    const next = vi.fn(async () => {})
    const retry = queue.runWhenAvailable(100, next, new AbortController().signal)
    release()
    await expect(active).rejects.toThrow('failed')
    await retry
    expect(cancelled).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledOnce()
    await expect(queue.runWhenAvailable(101, next, new AbortController().signal)).rejects.toThrow(/limit/)
    await expect(queue.runWhenAvailable(100, next, controller.signal)).rejects.toThrow('closed')
    expect(next).toHaveBeenCalledOnce()
  })

  it('paces large Relay fragments without delaying a direct leg', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] })
    try {
      const frame = new Uint8Array(48 * 1024)
      let relay = true
      const frames = paceRelayFragments([frame, frame, frame], () => relay)
      await expect(frames.next()).resolves.toEqual({ done: false, value: frame })
      let delivered = false
      const second = frames.next().then(result => { delivered = true; return result })
      await vi.advanceTimersByTimeAsync(40)
      expect(delivered).toBe(false)
      await vi.advanceTimersByTimeAsync(7)
      await expect(second).resolves.toEqual({ done: false, value: frame })
      relay = false
      await expect(frames.next()).resolves.toEqual({ done: false, value: frame })
      await expect(frames.next()).resolves.toMatchObject({ done: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('preempts normal sends for high priority while preserving intra-priority FIFO, anti-starvation, and custom limits', async () => {
    const queue = new SerialSend({ maxBytes: 1_000, maxCount: 6, maxConsecutiveHigh: 2 })
    const order: string[] = []
    let releaseActive!: () => void
    const activeGate = new Promise<void>(resolve => { releaseActive = resolve })

    const active = queue.run(200, async () => {
      order.push('active')
      await activeGate
    }, 'normal')
    await Promise.resolve()

    const n1 = queue.run(100, async () => { order.push('normal-1') }, 'normal')
    const n2 = queue.run(100, async () => { order.push('normal-2') }, 'normal')
    const h1 = queue.run(100, async () => { order.push('high-1') }, 'high')
    const h2 = queue.run(100, async () => { order.push('high-2') }, 'high')
    const h3 = queue.run(100, async () => { order.push('high-3') }, 'high')

    await expect(queue.run(500, async () => {}, 'high')).rejects.toThrow(/limit/)
    await expect(queue.run(1, async () => {}, 'normal')).rejects.toThrow(/limit/)

    releaseActive()
    await Promise.all([active, n1, n2, h1, h2, h3])
    expect(order).toEqual(['active', 'high-1', 'high-2', 'normal-1', 'high-3', 'normal-2'])
  })

  it('waits for Relay capacity and fails closed on disconnect', async () => {
    const socket = { readyState: 1, bufferedAmount: 600_000 }
    const pending = waitForRelayCapacity(socket)
    socket.bufferedAmount = 0; await pending
    socket.readyState = 3
    await expect(waitForRelayCapacity(socket)).rejects.toThrow(/Relay transport closed/)

    // Even when bufferedAmount > highWaterBytes, closed socket fails immediately with Relay transport closed.
    const closedHighSocket = { readyState: 3, bufferedAmount: 900_000 }
    await expect(waitForRelayCapacity(closedHighSocket)).rejects.toThrow(/Relay transport closed/)
  })

  it('tolerates draining Relay buffers beyond 10s when making progress, and fails on stall or maxWait', async () => {
    let nowMs = 0
    const drainingSocket = { readyState: 1, bufferedAmount: 1_200_000 }
    await waitForRelayCapacity(drainingSocket, {
      stallTimeoutMs: 15_000,
      maxWaitMs: 30_000,
      pollIntervalMs: 1_000,
      now: () => nowMs,
      sleep: async ms => {
        nowMs += ms
        if (nowMs <= 20_000) {
          drainingSocket.bufferedAmount = Math.max(0, drainingSocket.bufferedAmount - 50_000)
        }
      },
    })
    expect(nowMs).toBeGreaterThan(10_000)

    let stallNow = 0
    const stalledSocket = { readyState: 1, bufferedAmount: 900_000 }
    await expect(waitForRelayCapacity(stalledSocket, {
      stallTimeoutMs: 15_000,
      maxWaitMs: 30_000,
      pollIntervalMs: 5_000,
      now: () => stallNow,
      sleep: async ms => { stallNow += ms },
    })).rejects.toThrow(/Relay consumer is too slow or disconnected/)

    let maxNow = 0
    const slowSocket = { readyState: 1, bufferedAmount: 900_000 }
    await expect(waitForRelayCapacity(slowSocket, {
      stallTimeoutMs: 15_000,
      maxWaitMs: 30_000,
      pollIntervalMs: 5_000,
      now: () => maxNow,
      sleep: async ms => {
        maxNow += ms
        slowSocket.bufferedAmount = Math.max(600_000, slowSocket.bufferedAmount - 1_000)
      },
    })).rejects.toThrow(/Relay consumer is too slow or disconnected/)
  })

  it('paces Relay sends smoothly above burst capacity and aborts immediately on close or liveness loss', async () => {
    let clock = 0
    const sleeps: number[] = []
    const pacer = new RelaySendPacer({
      burstBytes: 384 * 1024,
      bytesPerSecond: 1024 * 1024,
      now: () => clock,
      sleep: async ms => {
        sleeps.push(ms)
        clock += ms
      },
    })

    // Within burst budget -> zero sleep
    await pacer.consume(128 * 1024)
    await pacer.consume(256 * 1024)
    expect(sleeps).toEqual([])

    // Exhausted burst -> paces at 1 MiB/s
    await pacer.consume(128 * 1024)
    expect(sleeps.length).toBeGreaterThan(0)
    expect(clock).toBeGreaterThanOrEqual(125)

    // Liveness false throws immediately
    await expect(pacer.consume(1024, () => false)).rejects.toThrow(/Relay transport closed/)

    // Real timer close() wakes pending waiter immediately without leaking timers
    vi.useFakeTimers()
    try {
      const livePacer = new RelaySendPacer({ burstBytes: 100, bytesPerSecond: 100 })
      await livePacer.consume(100)
      const pending = livePacer.consume(50)
      expect(vi.getTimerCount()).toBe(1)
      livePacer.close()
      await expect(pending).rejects.toThrow(/Relay transport closed/)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
