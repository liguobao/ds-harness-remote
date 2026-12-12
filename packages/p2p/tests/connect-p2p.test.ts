import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../scripts/test-scenarios.mjs'
import { connectP2P, generateSharedKey, type RtcPeerConnection } from '../src/index.js'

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

async function join(sharedKey: string | Uint8Array, address = host) {
  const index = sockets.length
  const controller = new AbortController()
  const create = vi.fn(() => { throw new Error('Unexpected RTC negotiation') })
  const pending = connectP2P({
    host: address, sharedKey, signal: controller.signal, timeoutMs: 1000, factory: { create },
  })
  await vi.waitFor(() => expect(sockets[index]?.sent).toHaveLength(1), { interval: 1 })
  const ws = sockets[index]!
  expect(String(ws.url)).toBe(`${address}/ws/v1/p2p`)
  ws.receive({ type: 'waiting' })
  return { ws, controller, create, pending }
}

describe('connectP2P signaling', () => {
  it('joins only the derived room, with the same room for text and binary keys', async () => {
    const key = generateSharedKey()
    expect(key).toMatch(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
    const bytes = Uint8Array.from(Buffer.from(key, 'base64url'))
    const roomId = createHmac('sha256', bytes).update('rtc-channel-core/room/v1').digest('base64url')
    const a = await join(key)
    const b = await join(bytes, 'ws://127.0.0.1:8080')
    const c = await join(generateSharedKey())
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
    const key = generateSharedKey()
    const cases = {
      plaintext: { host: 'ws://signal.example.com', sharedKey: key },
      credentials: { host: `wss://user:${key}@signal.example.com`, sharedKey: key },
      query: { host: `${host}?key=${key}`, sharedKey: key },
      padded: { host, sharedKey: key + '=' },
      noncanonical: { host, sharedKey: key.slice(0, -1) + 'B' },
      short: { host, sharedKey: new Uint8Array(31) },
      timeout: { host, sharedKey: key, timeoutMs: 0 },
      cancelled: { host, sharedKey: key, signal: AbortSignal.abort() },
    }
    await runScenarios(Object.entries(cases).map(([name, options]) => ({
      name,
      async run() {
        const result = await connectP2P(options).catch((error: unknown) => error)
        expect(result).toBeInstanceOf(Error)
        expect(String(result)).not.toContain(key)
        expect(sockets).toHaveLength(0)
      },
    })))
  })

  it('uses one deadline across matching and WebRTC, then closes both transports', async () => {
    const close = vi.fn()
    const pending = connectP2P({
      host, sharedKey: generateSharedKey(), timeoutMs: 30_000,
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
        const { ws, create, pending } = await join(generateSharedKey())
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
