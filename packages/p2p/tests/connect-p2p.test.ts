import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../scripts/test-scenarios.mjs'
import { connect, generatePairKey, type RtcPeerConnection } from '../src/index.js'

const host = 'wss://signal.example.com'
const sockets: FakeWebSocket[] = []

class FakeWebSocket {
  static readonly OPEN = 1
  readyState = 0
  sent: string[] = []
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onerror?: () => void
  onclose?: (event: { code: number; reason: string }) => void

  constructor(readonly url: string | URL) {
    sockets.push(this)
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN
      this.onopen?.()
    })
  }

  send(data: string) { this.sent.push(data) }
  receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }) }
  close(code = 1000) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code, reason: '' })
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

afterEach(() => {
  sockets.length = 0
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function join(pairKey: string | Uint8Array, address = host) {
  const index = sockets.length
  const controller = new AbortController()
  const create = vi.fn(() => { throw new Error('Unexpected RTC negotiation') })
  const pending = connect({
    host: address, pairKey, signal: controller.signal, timeoutMs: 1000, factory: { create },
  })
  await vi.waitFor(() => expect(sockets[index]?.sent).toHaveLength(1), { interval: 1 })
  const ws = sockets[index]!
  expect(String(ws.url)).toBe(`${address}/ws/v1/p2p`)
  ws.receive({ type: 'waiting' })
  return { ws, controller, create, pending }
}

describe('connect signaling', () => {
  it('uses the public endpoint only when host is omitted and never retries a private connection there', async () => {
    const pairKey = generatePairKey()
    const pending = connect({ pairKey })
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(1), { interval: 1 })
    expect(sockets[0]!.url).toBe('wss://share.r2049.cn/ws/v1/p2p')
    sockets[0]!.close()
    await expect(pending).rejects.toMatchObject({ code: 'P2P_SIGNAL_CLOSED' })

    const custom = await join(pairKey, host)
    custom.ws.onerror?.()
    await expect(custom.pending).rejects.toMatchObject({ code: 'P2P_SIGNAL_FAILED' })
    expect(sockets).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('joins only the derived room, with the same room for text and binary keys', async () => {
    const pairKey = generatePairKey()
    expect(pairKey).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
    const bytes = Uint8Array.from(Buffer.from(pairKey, 'base64url'))
    const roomId = createHmac('sha256', bytes).update('rtc-channel-core/room/v1').digest('base64url')
    const a = await join(pairKey)
    const b = await join(bytes, 'ws://127.0.0.1:8080')
    const c = await join(generatePairKey())
    for (const { ws, controller, pending } of [a, b, c]) {
      controller.abort()
      await expect(pending).rejects.toThrow()
      expect(ws.readyState).toBe(3)
    }
    expect(JSON.parse(a.ws.sent[0]!)).toEqual({ type: 'join', roomId })
    expect(JSON.parse(b.ws.sent[0]!)).toEqual({ type: 'join', roomId })
    expect(JSON.parse(c.ws.sent[0]!).roomId).not.toBe(roomId)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects invalid or cancelled requests before opening a socket', async () => {
    const pairKey = generatePairKey()
    const cases = {
      emptyHost: { host: '', pairKey },
      plaintext: { host: 'ws://signal.example.com', pairKey },
      credentials: { host: `wss://user:${pairKey}@signal.example.com`, pairKey },
      query: { host: `${host}?key=${pairKey}`, pairKey },
      padded: { host, pairKey: pairKey + '=' },
      noncanonical: { host, pairKey: pairKey.slice(0, -1) + 'B' },
      short: { host, pairKey: new Uint8Array(31) },
      negative: { host, pairKey, timeoutMs: -1 },
      fractional: { host, pairKey, timeoutMs: 0.5 },
      infinite: { host, pairKey, timeoutMs: Infinity },
      cancelled: { host, pairKey, signal: AbortSignal.abort() },
    }
    await runScenarios(Object.entries(cases).map(([name, options]) => ({
      name,
      async run() {
        const result = await connect(options).catch((error: unknown) => error)
        expect(result).toBeInstanceOf(Error)
        expect(String(result)).not.toContain(pairKey)
        expect(sockets).toHaveLength(0)
      },
    })))
  })

  it('fails closed when the random source returns only zeros', () => {
    const random = vi.spyOn(crypto, 'getRandomValues').mockReturnValueOnce(new Uint8Array(32))
    try {
      expect(() => generatePairKey()).toThrow()
    } finally {
      random.mockRestore()
    }
  })

  it('rejects predictable keys in either representation before opening a socket', async () => {
    const cases = {
      zero: new Uint8Array(32),
      constant: new Uint8Array(32).fill(255),
      padded: Uint8Array.from({ length: 32 }, (_, i) => i < 20 ? i * i : 0),
      ascending: Uint8Array.from({ length: 32 }, (_, i) => i),
      descending: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
      repeated: new TextEncoder().encode('0123456789abcdef'.repeat(2)),
      repeatedText: Buffer.from('F4u3b9RX17tL5c'.repeat(3) + 'A', 'base64url'),
      fewValues: Uint8Array.from({ length: 32 }, (_, i) => (i * i + 3) % 13),
    }
    await runScenarios(Object.entries(cases).map(([name, bytes]) => ({
      name,
      async run() {
        const encoded = Buffer.from(bytes).toString('base64url')
        for (const pairKey of [bytes, encoded]) {
          const result = await connect({ pairKey }).catch((error: unknown) => error)
          expect(result).toBeInstanceOf(Error)
          expect(String(result)).not.toContain(encoded)
          expect(sockets).toHaveLength(0)
        }
        expect(Buffer.from(bytes).toString('base64url')).toBe(encoded)
      },
    })))
  })

  it('renews an expired wait on the same host and bounds negotiation after a late match', async () => {
    const close = vi.fn()
    const pending = connect({
      host, pairKey: generatePairKey(), timeoutMs: 0,
      factory: { create: () => ({ close } as unknown as RtcPeerConnection) },
    })
    const failure = expect(pending).rejects.toMatchObject({ code: 'P2P_TIMEOUT' })
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(1), { interval: 1 })
    const first = sockets[0]!
    first.receive({ type: 'waiting' })
    await vi.advanceTimersByTimeAsync(60_000)
    first.close(1001)
    await vi.advanceTimersByTimeAsync(499)
    expect(sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(501)
    const next = sockets[1]!
    expect(next.url).toBe(first.url)
    expect(next.sent).toEqual(first.sent)
    expect(first.onmessage).toBeNull()
    next.receive({ type: 'waiting' })
    await vi.advanceTimersByTimeAsync(55_000)
    next.receive({ type: 'matched', role: 'responder', sessionId: crypto.randomUUID(), iceServers: [] })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await failure
    expect(close).toHaveBeenCalledOnce()
    expect(sockets).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('backs off on network failure and cancels without opening another socket', async () => {
    const controller = new AbortController()
    const pending = connect({ pairKey: generatePairKey(), timeoutMs: 0, signal: controller.signal })
    const failure = expect(pending).rejects.toMatchObject({ code: 'RTC_ABORTED' })
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(1), { interval: 1 })
    sockets[0]!.onerror?.()
    sockets[0]!.close(1006)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
    sockets[1]!.close(1006)
    await vi.advanceTimersByTimeAsync(999)
    expect(sockets).toHaveLength(2)
    controller.abort()
    await failure
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retires a silent socket, then aborts the active wait', async () => {
    const controller = new AbortController()
    const pending = connect({ pairKey: generatePairKey(), timeoutMs: 0, signal: controller.signal })
    const failure = expect(pending).rejects.toMatchObject({ code: 'RTC_ABORTED' })
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(1), { interval: 1 })
    await vi.advanceTimersByTimeAsync(66_000)
    expect(sockets[0]!.readyState).toBe(3)
    expect(sockets[1]!.sent).toHaveLength(1)
    controller.abort()
    await failure
    expect(sockets[1]!.readyState).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops indefinite waits on rejection, invalid frames or disconnection after matching', async () => {
    const cases = {
      invalid: (ws: FakeWebSocket) => ws.receive({ type: 'invalid' }),
      policy: (ws: FakeWebSocket) => ws.close(4008),
      full: (ws: FakeWebSocket) => ws.close(4009),
      matched: (ws: FakeWebSocket) => {
        ws.receive({ type: 'matched', role: 'responder', sessionId: crypto.randomUUID(), iceServers: [] })
        ws.close(1001)
      },
    }
    await runScenarios(Object.entries(cases).map(([name, interrupt]) => ({
      name,
      async run() {
        const index = sockets.length
        const close = vi.fn()
        const pending = connect({
          host, pairKey: generatePairKey(), timeoutMs: 0,
          factory: { create: () => ({ close } as unknown as RtcPeerConnection) },
        })
        const failure = expect(pending).rejects.toThrow()
        await vi.waitFor(() => expect(sockets[index]?.sent).toHaveLength(1), { interval: 1 })
        interrupt(sockets[index]!)
        await failure
        if (name === 'matched') expect(close).toHaveBeenCalledOnce()
        expect(vi.getTimerCount()).toBe(0)
        expect(sockets).toHaveLength(index + 1)
      },
    })))
  })

  it('uses one deadline across matching and WebRTC, then closes both transports', async () => {
    const close = vi.fn()
    const pending = connect({
      host, pairKey: generatePairKey(), timeoutMs: 30_000,
      // A responder waiting for an offer never invokes any SDP methods.
      factory: { create: () => ({ close } as unknown as RtcPeerConnection) },
    })
    const failure = expect(pending).rejects.toMatchObject({ code: 'P2P_TIMEOUT' })
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(1), { interval: 1 })
    const ws = sockets[0]!
    await vi.advanceTimersByTimeAsync(10_000)
    ws.receive({ type: 'matched', role: 'responder', sessionId: crypto.randomUUID(), iceServers: [] })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    await failure
    expect(close).toHaveBeenCalledOnce()
    expect(ws.readyState).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects interrupted or invalid signaling and releases the socket before RTC starts', async () => {
    const matched = { type: 'matched', role: 'initiator', sessionId: crypto.randomUUID(), iceServers: [] }
    const cases = {
      timeout: () => vi.advanceTimersByTimeAsync(1000),
      close: (ws: FakeWebSocket) => ws.close(),
      error: (ws: FakeWebSocket) => ws.onerror?.(),
      unknown: (ws: FakeWebSocket) => ws.receive({ type: 'unknown' }),
      role: (ws: FakeWebSocket) => ws.receive({ ...matched, role: 'other' }),
      turn: (ws: FakeWebSocket) => ws.receive({ ...matched, iceServers: [{ urls: ['turn:relay.example.com'] }] }),
    }
    await runScenarios(Object.entries(cases).map(([name, interrupt]) => ({
      name,
      async run() {
        const { ws, create, pending } = await join(generatePairKey())
        const rejected = expect(pending).rejects.toThrow()
        await interrupt(ws)
        await rejected
        expect(create).not.toHaveBeenCalled()
        expect(ws.readyState).toBe(3)
        expect(vi.getTimerCount()).toBe(0)
      },
    })))
  })
})
