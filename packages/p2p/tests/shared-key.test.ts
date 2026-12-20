import { describe, expect, it } from 'vitest'
import { runScenarios } from '../scripts/test-scenarios.mjs'
import { RTC_CHUNK_MAX_MESSAGE_BYTES } from '../src/rtc-chunking.js'
import { authenticate, generatePairKey, pairingKey, type Negotiation } from '../src/shared-key.js'

class Pipe {
  remote?: Pipe
  frames: Uint8Array[] = []
  listener?: (bytes: Uint8Array) => void
  async connect() {}
  async send(bytes: Uint8Array) {
    this.frames.push(bytes)
    this.remote?.listener?.(bytes)
  }
  onMessage(listener: (bytes: Uint8Array) => void) {
    this.listener = listener
    return () => { this.listener = undefined }
  }
}

const offer = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n'
const answer = 'v=0\r\na=fingerprint:sha-256 CC:DD\r\n'
const session: Negotiation = { role: 'initiator', sessionId: 'one', offer, answer }

async function pair(first: CryptoKey, second: CryptoKey, overrides: Partial<Negotiation> = {}, confirmReady = false) {
  const a = new Pipe()
  const b = new Pipe()
  a.remote = b
  b.remote = a
  const signal = new AbortController().signal
  const results = await Promise.allSettled([
    authenticate(a, first, session, signal, confirmReady),
    authenticate(b, second, { ...session, role: 'responder', ...overrides }, signal, confirmReady),
  ])
  expect(a.listener).toBeUndefined()
  expect(b.listener).toBeUndefined()
  return { a, b, results: results.map(result => result.status) }
}

describe('shared key authentication', () => {
  it('requires both peers to agree on the key, roles, session and DTLS descriptions', async () => {
    const { key, roomId } = await pairingKey(generatePairKey())
    const impostor = await pairingKey(roomId)
    const other = await pairingKey(generatePairKey())
    await runScenarios([
      { name: 'different key', secret: other.key },
      { name: 'gateway knows only the matching identifier', secret: impostor.key },
      { name: 'changed offer', change: { offer: answer } },
      { name: 'changed answer', change: { answer: offer } },
      { name: 'different session', change: { sessionId: 'two' } },
      { name: 'same role', change: { role: 'initiator' as const } },
    ].map(({ name, secret, change }) => ({
      name,
      async run() {
        const { results } = await pair(key, secret ?? key, change)
        expect(results).toEqual(['rejected', 'rejected'])
      },
    })))
  })

  it('confirms LAN readiness with the other peer’s fresh nonce after proof verification', async () => {
    const { key } = await pairingKey(generatePairKey())
    const { a, b, results } = await pair(key, key, {}, true)
    expect(results).toEqual(['fulfilled', 'fulfilled'])
    expect(a.frames[2]).toEqual(b.frames[0])
    expect(b.frames[2]).toEqual(a.frames[0])
  })

  it('hands off a batched LAN echo and first messages exactly once after authentication', async () => {
    const { key } = await pairingKey(generatePairKey())
    const a = new Pipe()
    const b = new Pipe()
    a.remote = b
    b.remote = a
    const signal = new AbortController().signal
    const received: Uint8Array[] = []
    // Hold A's ready echo until A has accepted B's echo and sends its first
    // application message. Deliver the batch without yielding to microtasks.
    const send = a.send.bind(a)
    a.send = async bytes => {
      if (a.frames.length === 2) {
        a.frames.push(bytes)
        return
      }
      if (a.frames.length === 3) b.listener!(a.frames[2]!)
      await send(bytes)
    }
    const first = new Uint8Array([1])
    const second = new Uint8Array(32).fill(2)
    await Promise.all([
      authenticate(a, key, session, signal, true).then(() => {
        void a.send(first)
        void a.send(second)
      }),
      authenticate(b, key, { ...session, role: 'responder' }, signal, true, queued => {
        b.onMessage(bytes => received.push(bytes))
        received.push(...queued)
      }),
    ])
    const third = new Uint8Array([3])
    await a.send(third)
    expect(received).toEqual([first, second, third])
  })

  it('never delivers queued LAN data on proof, echo, cancellation or queue limit failure', async () => {
    const { key } = await pairingKey(generatePairKey())
    await runScenarios(['proof', 'echo', 'abort', 'bytes', 'count'].map(name => ({
      name,
      async run() {
        const pipe = new Pipe()
        const controller = new AbortController()
        let ready = false
        const pending = authenticate(pipe, key, session, controller.signal, true, () => { ready = true })
        await Promise.resolve()
        const nonce = pipe.frames[0]!
        const input = pipe.listener!
        input(crypto.getRandomValues(new Uint8Array(32)))
        input(new Uint8Array(32))
        input(name === 'echo' ? new Uint8Array(32) : nonce)
        input(new Uint8Array([1]))
        if (name === 'abort') controller.abort()
        if (name === 'bytes') input(new Uint8Array(RTC_CHUNK_MAX_MESSAGE_BYTES))
        if (name === 'count') for (let i = 0; i < 64; i++) input(new Uint8Array())
        if (name !== 'proof') expect(pipe.listener).toBeUndefined()
        await expect(pending).rejects.toThrow('authentication failed')
        expect(ready).toBe(false)
        expect(pipe.listener).toBeUndefined()
      },
    })))
  })

  it('authenticates once, then rejects captured frames even if the gateway repeats its session ID', async () => {
    const { key } = await pairingKey(generatePairKey())
    const { a, b, results } = await pair(key, key)
    expect(results).toEqual(['fulfilled', 'fulfilled'])
    expect(b.frames).toHaveLength(2)
    const replay = new Pipe()
    const result = authenticate(replay, key, session, new AbortController().signal)
    for (const frame of b.frames) replay.listener!(frame)
    await expect(result).rejects.toThrow()
    expect(replay.frames[0]).not.toEqual(a.frames[0])
    expect(replay.listener).toBeUndefined()
  })

  it('rejects reflection, early application data and cancellation while waiting for a proof', async () => {
    const { key } = await pairingKey(generatePairKey())
    await runScenarios(['reflection', 'early data', 'abort'].map(name => ({
      name,
      async run() {
        const pipe = new Pipe()
        const controller = new AbortController()
        if (name === 'reflection') pipe.remote = pipe
        const pending = authenticate(pipe, key, session, controller.signal)
        if (name === 'early data') pipe.listener!(new Uint8Array([1]))
        if (name === 'abort') controller.abort()
        await expect(pending).rejects.toThrow()
        expect(pipe.listener).toBeUndefined()
      },
    })))
  })
})
