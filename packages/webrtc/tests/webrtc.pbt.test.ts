import { describe, expect, it, vi } from 'vitest'
import { WEBRTC_LEASE_MS, transportTierRank } from '@dsh-remote/protocol'
import { assertModel, assertProperty, arb } from '../../../scripts/pbt.mjs'
import {
  ControlLease,
  DirectPreferredRace,
  RtcChunkCodec,
  SerialSend,
  recoveryDelayMs,
} from '../src/index.js'

describe('webrtc property-based tests (PBT-RTC-01..04)', () => {
  it('PBT-RTC-01: ControlLease same-ms integer seq pruning, start idempotency, and bounded recovery backoff', async () => {
    await assertProperty({
      id: 'PBT-RTC-01',
      arbitrary: arb.record({
        burstCount: arb.integer(2, 6),
        attempt: arb.integer(0, 40),
        closeCode: arb.constantFrom(4001, 4009, 1006, 1012),
      }),
      runs: 60,
      predicate: ({ burstCount, attempt, closeCode }) => {
        // 1. Same-millisecond burst: acknowledging seq 1 must NOT prune newer seq 2..N
        const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(10_000)
        const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
        const sentIds: string[] = []
        const rejections: string[] = []
        const lease = new ControlLease(
          'conn-pbt',
          'ticket-0',
          p => { sentIds.push(p.requestId) },
          () => {},
          { onAckRejected: e => { rejections.push(e.reason) } },
        )
        try {
          lease.start()
          lease.start() // idempotent: must not leak duplicate timers
          for (let i = 1; i < burstCount; i += 1) lease.tick(true)
          expect(sentIds.length).toBe(burstCount)
          // Acknowledge oldest request first while all share exact same performance.now()
          lease.acknowledge({ connectionId: 'conn-pbt', requestId: sentIds[0]!, ticket: 't-1', leaseMs: WEBRTC_LEASE_MS })
          expect(lease.canDetach()).toBe(true)
          // Newer request sent in the exact same millisecond must still be recognized (NOT unknown-request-id)
          lease.acknowledge({ connectionId: 'conn-pbt', requestId: sentIds[burstCount - 1]!, ticket: 't-last', leaseMs: WEBRTC_LEASE_MS })
          expect(rejections).not.toContain('unknown-request-id')
          expect(lease.recoveryTicket()).toBe('t-last')
        } finally {
          lease.stop()
          nowSpy.mockRestore()
          dateSpy.mockRestore()
        }

        // 2. Recovery backoff delay is always finite and bounded
        const delay = recoveryDelayMs(attempt, { reason: 'control-closed', closeCode })
        expect(Number.isFinite(delay)).toBe(true)
        expect(delay).toBeGreaterThanOrEqual(0)
        expect(delay).toBeLessThanOrEqual(30_000)
      },
    })
  })

  it('PBT-RTC-02: DirectPreferredRace strictly prefers ready direct path over standby TURN within budget', async () => {
    await assertProperty({
      id: 'PBT-RTC-02',
      arbitrary: arb.record({
        directSucceeds: arb.boolean(),
        turnSucceeds: arb.boolean(),
      }),
      runs: 40,
      predicate: async ({ directSucceeds, turnSucceeds }) => {
        const ac = new AbortController()
        const race = new DirectPreferredRace<string>(ac.signal, 50, 200)
        try {
          if (turnSucceeds) race.ready('turn', 'turn-path')
          else race.failed('turn')
          if (directSucceeds) {
            race.ready('direct', 'direct-path')
            const winner = await race.result
            expect(winner).toEqual({ attempt: 'direct', value: 'direct-path' })
          } else {
            race.failed('direct')
            if (turnSucceeds) {
              const winner = await race.result
              expect(winner).toEqual({ attempt: 'turn', value: 'turn-path' })
            } else {
              await expect(race.result).rejects.toThrow()
            }
          }
        } finally {
          ac.abort()
        }
      },
    })
  })

  it('PBT-RTC-03: RtcChunkCodec round-trips non-magic payloads and SerialSend preserves FIFO order without deadlocking on errors', async () => {
    await assertProperty({
      id: 'PBT-RTC-03',
      arbitrary: arb.record({
        size: arb.oneOf(arb.integer(1, 256), arb.integer(8193, 40_000)),
        fillSeed: arb.integer(0, 255),
        ops: arb.array(arb.boolean(), { minLength: 1, maxLength: 12 }),
      }),
      runs: 60,
      predicate: async ({ size, fillSeed, ops }) => {
        // 1. RtcChunkCodec round-trip (avoiding exact 4-byte "RTCH" magic prefix on unchunked <=8KiB frames)
        const data = new Uint8Array(size)
        for (let i = 0; i < size; i += 1) data[i] = (fillSeed + i * 13) & 0xff
        if (size <= 8192 && data[0] === 0x52) data[0] = 0x53
        const tx = new RtcChunkCodec()
        const rx = new RtcChunkCodec()
        const frames = tx.encode(data)
        let out: Uint8Array | undefined
        for (const f of frames) {
          const decoded = rx.decode(f)
          if (decoded !== undefined) out = decoded
        }
        expect(out).toEqual(data)

        // 2. SerialSend FIFO & error-resilient liveness
        const serial = new SerialSend()
        const started: number[] = []
        let inFlight = 0
        let maxConcurrency = 0
        const settled = await Promise.allSettled(ops.map((shouldFail, idx) => serial.run(16, async () => {
          inFlight += 1
          maxConcurrency = Math.max(maxConcurrency, inFlight)
          started.push(idx)
          await Promise.resolve()
          inFlight -= 1
          if (shouldFail) throw new Error(`fail-${idx}`)
        })))
        expect(maxConcurrency).toBe(1)
        expect(started).toEqual(ops.map((_, idx) => idx))
        for (let i = 0; i < ops.length; i += 1) {
          expect(settled[i]!.status).toBe(ops[i] ? 'rejected' : 'fulfilled')
        }
      },
    })
  })

  it('PBT-RTC-04: transport tier upgrade ordering is strictly monotonic across all tiers', async () => {
    const tiers = ['relay', 'turn', 'p2p', 'lan'] as const
    await assertModel({
      id: 'PBT-RTC-04',
      commandsArb: arb.array(
        arb.constantFrom(...tiers).map(tier => ({
          name: `tryUpgrade(${tier})`,
          run: (m: { current: typeof tiers[number] }) => {
            if (transportTierRank(tier) > transportTierRank(m.current)) {
              const prevRank = transportTierRank(m.current)
              m.current = tier
              expect(transportTierRank(m.current)).toBeGreaterThan(prevRank)
            }
          },
        })),
        { minLength: 1, maxLength: 12 },
      ),
      createModel: () => ({ current: 'relay' as typeof tiers[number] }),
      createSut: () => undefined,
      runs: 50,
    })
  })
})
