import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../scripts/test-scenarios.mjs'
import { connect, generateKey, type RtcPeerConnection } from '../src/index.js'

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

async function join(key: string | Uint8Array, address = host) {
  const index = sockets.length
  const controller = new AbortController()
  const create = vi.fn(() => { throw new Error('Unexpected RTC negotiation') })
  const pending = connect({
    host: address, key, signal: controller.signal, timeoutMs: 1000, factory: { create },
  })
  await vi.waitFor(() => expect(sockets[index]?.sent).toHaveLength(1), { interval: 1 })
  const ws = sockets[index]!
  expect(String(ws.url)).toBe(`${address}/ws/v1/p2p`)
  ws.receive({ type: 'waiting' })
  return { ws, controller, create, pending }
}

describe('connect signaling', () => {
  it('uses the public endpoint only when host is omitted and never retries a private connection there', async () => {
    const key = generateKey()
    const pending = connect({ key })
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(1), { interval: 1 })
    expect(sockets[0]!.url).toBe('wss://share.r2049.cn/ws/v1/p2p')
    sockets[0]!.close()
    await expect(pending).rejects.toMatchObject({ code: 'P2P_SIGNAL_CLOSED' })

    const custom = await join(key, host)
    custom.ws.onerror?.()
    await expect(custom.pending).rejects.toMatchObject({ code: 'P2P_SIGNAL_FAILED' })
    expect(sockets).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('joins only the derived room, with the same room for text and binary keys', async () => {
    const key = generateKey()
    expect(key).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
    const bytes = Uint8Array.from(Buffer.from(key, 'base64url'))
    const roomId = createHmac('sha256', bytes).update('rtc-channel-core/room/v1').digest('base64url')
    const a = await join(key)
    const b = await join(bytes, 'ws://127.0.0.1:8080')
    const c = await join(generateKey())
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
    const key = generateKey()
    const cases = {
      emptyHost: { host: '', key },
      plaintext: { host: 'ws://signal.example.com', key },
      credentials: { host: `wss://user:${key}@signal.example.com`, key },
      query: { host: `${host}?key=${key}`, key },
      padded: { host, key: key + '=' },
      noncanonical: { host, key: key.slice(0, -1) + 'B' },
      short: { host, key: new Uint8Array(31) },
      timeout: { host, key, timeoutMs: 0 },
      cancelled: { host, key, signal: AbortSignal.abort() },
    }
    await runScenarios(Object.entries(cases).map(([name, options]) => ({
      name,
      async run() {
        const result = await connect(options).catch((error: unknown) => error)
        expect(result).toBeInstanceOf(Error)
        expect(String(result)).not.toContain(key)
        expect(sockets).toHaveLength(0)
      },
    })))
  })

  it('fails closed when the random source returns only zeros', () => {
    const random = vi.spyOn(crypto, 'getRandomValues').mockReturnValueOnce(new Uint8Array(32))
    try {
      expect(() => generateKey()).toThrow()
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
        for (const key of [bytes, encoded]) {
          const result = await connect({ key }).catch((error: unknown) => error)
          expect(result).toBeInstanceOf(Error)
          expect(String(result)).not.toContain(encoded)
          expect(sockets).toHaveLength(0)
        }
        expect(Buffer.from(bytes).toString('base64url')).toBe(encoded)
      },
    })))
  })

  it('uses one deadline across matching and WebRTC, then closes both transports', async () => {
    const close = vi.fn()
    const pending = connect({
      host, key: generateKey(), timeoutMs: 30_000,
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
        const { ws, create, pending } = await join(generateKey())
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
