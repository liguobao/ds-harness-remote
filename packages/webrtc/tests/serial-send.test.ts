import { describe, expect, it, vi } from 'vitest'
import { SerialSend } from '../src/serial-send.js'
import { paceRelayFragments, waitForRelayCapacity } from '../src/websocket-backpressure.js'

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

  it('waits for Relay capacity and fails closed on disconnect', async () => {
    const socket = { readyState: 1, bufferedAmount: 600_000 }
    const pending = waitForRelayCapacity(socket)
    socket.bufferedAmount = 0; await pending
    socket.readyState = 3
    await expect(waitForRelayCapacity(socket)).rejects.toThrow(/closed/)
  })
})
