import { beforeEach, describe, expect, it, vi } from 'vitest'

const { encodeMessageSpy, setRealEncode } = vi.hoisted(() => {
  let realEncode: ((msg: unknown) => Uint8Array) | undefined
  const spy = vi.fn((msg: unknown) => realEncode!(msg))
  return {
    encodeMessageSpy: spy,
    setRealEncode: (fn: (msg: unknown) => Uint8Array) => { realEncode = fn },
  }
})

vi.mock('@ds-harness-remote/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ds-harness-remote/protocol')>()
  setRealEncode(actual.encodeMessage as (msg: unknown) => Uint8Array)
  return {
    ...actual,
    encodeMessage: (...args: Parameters<typeof actual.encodeMessage>) => encodeMessageSpy(...args),
  }
})

import { MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { CodexFrameBuffer } from '../src/codex/frame-buffer.js'
import { mayExceedJsonUtf8Limit } from '../src/frame-size-guard.js'
import { SafeLogger } from '../src/logging.js'

function createCaptureLogger() {
  const warns: string[] = []
  const logger = new SafeLogger({
    info: () => {},
    debug: () => {},
    error: () => {},
    warn: (message: string) => { warns.push(message) },
  })
  return { logger, warns }
}

describe('mayExceedJsonUtf8Limit', () => {
  it('skips small JSON payloads and conservatively falls back for large, escaped, deep, cyclic, or toJSON inputs', () => {
    expect(mayExceedJsonUtf8Limit({ delta: 'hello world', seq: 42, ok: true }, 1024)).toBe(false)
    expect(mayExceedJsonUtf8Limit({ text: '\u0000'.repeat(20) }, 100)).toBe(true)
    expect(mayExceedJsonUtf8Limit({ toJSON: () => 'x'.repeat(10_000) }, 1024)).toBe(true)

    // Non-plain boxed primitive with overridden toString must fall back to exact encoding.
    const boxed = Object.defineProperty(new String(''), 'toString', {
      value: () => 'x'.repeat(5 * 1024 * 1024),
    })
    expect(mayExceedJsonUtf8Limit(boxed, 1024)).toBe(true)
    expect(mayExceedJsonUtf8Limit({ payload: boxed }, 1024)).toBe(true)

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(mayExceedJsonUtf8Limit(cyclic, 1024)).toBe(true)

    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 40; i += 1) deep = { child: deep }
    expect(mayExceedJsonUtf8Limit(deep, 1024 * 1024)).toBe(true)
  })
})

describe('CodexFrameBuffer offline buffering', () => {
  beforeEach(() => {
    encodeMessageSpy.mockClear()
  })

  it('skips encodeMessage for small deltas while still rejecting oversized frames fail-closed', () => {
    const { logger, warns } = createCaptureLogger()
    const buffer = new CodexFrameBuffer(logger)
    const now = 1_000_000

    for (let i = 0; i < 20; i += 1) {
      buffer.bufferFrame('thr-1', { method: 'item/agentMessage/delta', params: { delta: `chunk-${i}` } }, now + i)
    }
    expect(encodeMessageSpy).not.toHaveBeenCalled()
    expect(buffer.entries.get('thr-1')?.frames).toHaveLength(20)

    buffer.bufferFrame('thr-1', {
      method: 'item/agentMessage/delta',
      params: { delta: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES) },
    }, now + 21)
    expect(encodeMessageSpy).toHaveBeenCalledTimes(1)
    expect(buffer.entries.get('thr-1')?.frames).toHaveLength(20)
    expect(warns.some(w => w.includes('Skipped buffering oversized Codex frame'))).toBe(true)
  })

  it('prunes expired prefixes in O(1) fast path and evicts expired threads before active LRU threads', async () => {
    const { logger } = createCaptureLogger()
    const buffer = new CodexFrameBuffer(logger, 4, 2, 1000)

    buffer.bufferFrame('thr-expired', { method: 'item/agentMessage/delta', params: { delta: 'old' } }, 100)
    buffer.bufferFrame('thr-active-1', { method: 'item/agentMessage/delta', params: { delta: 'a' } }, 900)
    buffer.bufferFrame('thr-active-1', { method: 'item/agentMessage/delta', params: { delta: 'b' } }, 1500)
    // At t=1500, thr-expired (at=100) is expired; adding thr-active-2 should drop thr-expired, not thr-active-1.
    buffer.bufferFrame('thr-active-2', { method: 'item/agentMessage/delta', params: { delta: 'c' } }, 1500)

    expect(buffer.entries.has('thr-expired')).toBe(false)
    expect(buffer.entries.has('thr-active-1')).toBe(true)
    expect(buffer.entries.has('thr-active-2')).toBe(true)

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(2000)
    try {
      const replayed: string[] = []
      const res = await buffer.replayBufferedFrames('thr-active-1', async frame => {
        replayed.push((frame.params as { delta: string }).delta)
      })
      // Frame 'a' (at=900) expired at t=2000 (validAfter=1000); only 'b' (at=1500) replays.
      expect(replayed).toEqual(['b'])
      expect(res).toEqual({ count: 1, truncated: true })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('prunes middle expired frames after restoreBufferedFrames merges out-of-order timestamps', async () => {
    const { logger } = createCaptureLogger()
    const buffer = new CodexFrameBuffer(logger, 10, 4, 1000)
    buffer.bufferFrame('thr-1', { method: 'item/agentMessage/delta', params: { delta: 'first' } }, 1000)
    buffer.bufferFrame('thr-1', { method: 'item/agentMessage/delta', params: { delta: 'second' } }, 1050)

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1100)
    try {
      await expect(buffer.replayBufferedFrames('thr-1', async frame => {
        if ((frame.params as { delta: string }).delta === 'first') {
          // Simulate an out-of-order frame arriving during failed replay before rollback restores older frames.
          buffer.bufferFrame('thr-1', { method: 'item/agentMessage/delta', params: { delta: 'backstep' } }, 900)
          buffer.bufferFrame('thr-1', { method: 'item/agentMessage/delta', params: { delta: 'latest' } }, 1100)
          throw new Error('transient')
        }
      })).rejects.toThrow('transient')

      // At t=1950 (validAfter=950), 'first'(1000), 'second'(1050), 'latest'(1100) are valid; middle 'backstep'(900) is expired.
      nowSpy.mockReturnValue(1950)
      const replayed: string[] = []
      await buffer.replayBufferedFrames('thr-1', async frame => {
        replayed.push((frame.params as { delta: string }).delta)
      })
      expect(replayed).toEqual(['first', 'second', 'latest'])
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe('AcpRemoteGateway offline buffering', () => {
  beforeEach(() => {
    encodeMessageSpy.mockClear()
  })

  it('skips encodeMessage for small offline deltas, rate-limits buffer warns, and bounds buffered sessions', async () => {
    const { logger, warns } = createCaptureLogger()
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [] }, logger)
    const internal = gateway as unknown as {
      recentFrames: Map<string, Array<{ method: string; params: unknown; at: number }>>
      publishToSession: (sessionId: string, frame: { method: string; params: unknown }) => Promise<void>
    }

    let clock = 1_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      for (let i = 0; i < 50; i += 1) {
        clock += 50
        await internal.publishToSession('cursor:s1', {
          method: 'session/update',
          params: { sessionId: 'cursor:s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `tok-${i}` } } },
        })
      }

      expect(encodeMessageSpy).not.toHaveBeenCalled()
      expect(internal.recentFrames.get('cursor:s1')).toHaveLength(50)
      const bufferWarnsBefore = warns.filter(w => w.includes('Buffered ACP frame for later replay'))
      expect(bufferWarnsBefore).toHaveLength(1)

      // Advance past the 10s warn interval: next frame emits one warn reporting 49 suppressed frames.
      clock += 10_000
      await internal.publishToSession('cursor:s1', {
        method: 'session/update',
        params: { sessionId: 'cursor:s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tok-after' } } },
      })
      const bufferWarnsAfter = warns.filter(w => w.includes('Buffered ACP frame for later replay'))
      expect(bufferWarnsAfter).toHaveLength(2)
      expect(bufferWarnsAfter[1]).toContain('"buffered":51')
      expect(bufferWarnsAfter[1]).toContain('"suppressed":49')

      // Oversized offline frame still invokes exact encodeMessage and is dropped without buffering.
      await internal.publishToSession('cursor:s1', {
        method: 'session/update',
        params: { sessionId: 'cursor:s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'z'.repeat(MAX_SECURE_MESSAGE_BYTES) } } },
      })
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)
      expect(internal.recentFrames.get('cursor:s1')).toHaveLength(51)

      // Global session cap (64) evicts oldest sessions.
      for (let s = 0; s < 70; s += 1) {
        clock += 10
        await internal.publishToSession(`cursor:bulk-${s}`, {
          method: 'session/update',
          params: { sessionId: `cursor:bulk-${s}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } },
        })
      }
      expect(internal.recentFrames.size).toBeLessThanOrEqual(64)
      expect(internal.recentFrames.has('cursor:s1')).toBe(false)
      expect(internal.recentFrames.has('cursor:bulk-69')).toBe(true)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('prunes middle expired ACP frames when wall clock jumps backwards', async () => {
    const { logger } = createCaptureLogger()
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [] }, logger)
    const internal = gateway as unknown as {
      recentFrames: Map<string, Array<{ method: string; params: unknown; at: number }>>
      publishToSession: (sessionId: string, frame: { method: string; params: unknown }) => Promise<void>
      pruneFrameBuffer: (sessionId: string, now?: number) => void
    }
    const makeFrame = (text: string) => ({
      method: 'session/update',
      params: { sessionId: 'cursor:clock', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    })

    let clock = 1_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      await internal.publishToSession('cursor:clock', makeFrame('first'))
      clock = 900_000
      await internal.publishToSession('cursor:clock', makeFrame('stale-middle'))
      clock = 1_100_000
      await internal.publishToSession('cursor:clock', makeFrame('third'))

      // TTL is 300_000ms; at now=1_250_000 (validAfter=950_000), only 'stale-middle' (900_000) is expired.
      internal.pruneFrameBuffer('cursor:clock', 1_250_000)
      const remaining = (internal.recentFrames.get('cursor:clock') ?? []).map(
        f => ((f.params as { update: { content: { text: string } } }).update.content.text),
      )
      expect(remaining).toEqual(['first', 'third'])
    } finally {
      nowSpy.mockRestore()
    }
  })
})
