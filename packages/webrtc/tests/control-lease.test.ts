import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlLease, type ControlLeaseAckRejectedEvent } from '../src/control-lease.js'

const requests: Array<{ connectionId: string; requestId: string; ticket: string }> = []
function setup() {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
  requests.length = 0
  const expired = vi.fn()
  const lease = new ControlLease('connection', 'initial', p => { requests.push(p) }, expired)
  lease.start()
  const ack = (requestId = requests.at(-1)!.requestId) => lease.acknowledge({ connectionId: 'connection', requestId, ticket: 'renewed', leaseMs: 300_000 })
  return { lease, ack, expired }
}
afterEach(() => { vi.useRealTimers() })

describe('connection authorization lease', () => {
  it('requires a matched confirmation and counts the deadline from the request, not receipt', () => {
    const { lease, ack, expired } = setup()
    expect(lease.canDetach()).toBe(false)
    expect(lease.remainingMs()).toBeUndefined()
    ack('unknown')
    expect(lease.canDetach()).toBe(false)
    vi.advanceTimersByTime(10_000)
    ack()
    expect(lease.canDetach()).toBe(true)
    expect(lease.recoveryTicket()).toBe('renewed')
    expect(lease.remainingMs()).toBe(290_000)
    vi.advanceTimersByTime(290_000)
    expect(lease.canDetach()).toBe(false)
    expect(expired).toHaveBeenCalledOnce()
    expect(lease.remainingMs()).toBeUndefined()
  })

  it('accepts 26-second ACKs across the original five-minute deadline', () => {
    const { lease, ack, expired } = setup()
    for (let round = 0; round < 12; round++) {
      const pending = requests.at(-1)!
      vi.advanceTimersByTime(26_000)
      expect(requests.at(-1)).toBe(pending)
      ack(pending.requestId)
      expect(lease.remainingMs()).toBe(274_000)
      vi.advanceTimersByTime(1_000)
      expect(requests.at(-1)!.ticket).toBe('renewed')
    }
    expect(expired).not.toHaveBeenCalled()
    lease.stop()
  })

  it('does not renew from stale replies, unanswered retries, or reconnection attempts', () => {
    const { lease, ack, expired } = setup()
    ack()
    const first = requests[0]!.requestId
    vi.advanceTimersByTime(100_000)
    ack(first)
    vi.advanceTimersByTime(200_000)
    expect(expired).toHaveBeenCalledOnce()
    expect(lease.valid()).toBe(false)
  })

  it('checks elapsed time synchronously after timer suspension and cannot revive an expired lease', () => {
    const { lease, ack, expired } = setup()
    ack()
    vi.setSystemTime(Date.now() + 300_001)
    expect(lease.valid()).toBe(false)
    ack()
    expect(expired).toHaveBeenCalledOnce()
    expect(lease.canDetach()).toBe(false)
  })

  it('rate-limits failed attempts while a forced recovery confirmation can retry immediately', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const request = vi.fn(() => { throw new Error('control unavailable') })
    const lease = new ControlLease('connection', 'ticket', request, vi.fn())
    lease.start()
    vi.advanceTimersByTime(24_000)
    expect(request).toHaveBeenCalledTimes(1)
    lease.tick(true)
    expect(request).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(25_000)
    expect(request).toHaveBeenCalledTimes(3)
    lease.stop()
  })

  it('renews an active lease with fresh confirmation and cancels work on local disposal', () => {
    const { lease, ack, expired } = setup()
    ack()
    vi.advanceTimersByTime(200_000)
    ack()
    vi.advanceTimersByTime(100_000)
    expect(lease.canDetach()).toBe(true)
    lease.stop()
    const count = requests.length
    vi.advanceTimersByTime(400_000)
    expect(requests).toHaveLength(count)
    expect(expired).not.toHaveBeenCalled()
    expect(lease.canDetach()).toBe(false)
  })

  it('accepts out-of-order ACKs within the sliding window without allowing older ACKs to downgrade a newer confirmation', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const sent: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const expired = vi.fn()
    const rejected: ControlLeaseAckRejectedEvent[] = []
    const lease = new ControlLease('connection', 'initial-secret', p => { sent.push(p) }, expired, {
      onAckRejected: event => rejected.push(event),
    })
    lease.start()
    const firstId = sent[0]!.requestId

    vi.advanceTimersByTime(5_000)
    lease.tick(true)
    const secondId = sent[1]!.requestId
    expect(secondId).not.toBe(firstId)

    // Out-of-order ACK for the earlier in-flight request is accepted instead of dropped.
    vi.advanceTimersByTime(1_000)
    lease.acknowledge({ connectionId: 'connection', requestId: firstId, ticket: 'ticket-1', leaseMs: 300_000 })
    expect(lease.canDetach()).toBe(true)
    expect(lease.recoveryTicket()).toBe('ticket-1')
    expect(lease.remainingMs()).toBe(294_000)

    // Subsequent ACK for the newer in-flight request extends the deadline further.
    vi.advanceTimersByTime(1_000)
    lease.acknowledge({ connectionId: 'connection', requestId: secondId, ticket: 'ticket-2', leaseMs: 300_000 })
    expect(lease.recoveryTicket()).toBe('ticket-2')
    expect(lease.remainingMs()).toBe(298_000)

    // After confirming a newer request, a delayed older request ACK is rejected and cannot downgrade ticket/deadline.
    vi.advanceTimersByTime(25_000)
    const thirdId = sent.at(-1)!.requestId
    vi.advanceTimersByTime(2_000)
    lease.tick(true)
    const fourthId = sent.at(-1)!.requestId
    vi.advanceTimersByTime(1_000)
    lease.acknowledge({ connectionId: 'connection', requestId: fourthId, ticket: 'ticket-4', leaseMs: 300_000 })
    expect(lease.recoveryTicket()).toBe('ticket-4')
    const countBeforeStale = sent.length
    lease.acknowledge({ connectionId: 'connection', requestId: thirdId, ticket: 'stale-ticket-3', leaseMs: 300_000 })
    expect(lease.recoveryTicket()).toBe('ticket-4')
    expect(rejected.at(-1)).toMatchObject({ reason: 'unknown-request-id', requestId: thirdId })
    // Cooldown suppresses spurious retries right after a recent request.
    expect(sent.length).toBe(countBeforeStale)
    expect(expired).not.toHaveBeenCalled()
    lease.stop()
  })

  it('rejects non-protocol leaseMs and empty tickets via onAckRejected without console output or retry storms', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const sent: Array<{ connectionId: string; requestId: string; ticket: string }> = []
      const expired = vi.fn()
      const rejected: ControlLeaseAckRejectedEvent[] = []
      const lease = new ControlLease('connection', 'initial-secret', p => { sent.push(p) }, expired, {
        onAckRejected: event => rejected.push(event),
      })
      lease.start()

      vi.advanceTimersByTime(10_000)
      const countBeforeInvalid = sent.length
      lease.acknowledge({ connectionId: 'connection', requestId: sent.at(-1)!.requestId, ticket: 'secret-too-short', leaseMs: 60_000 })
      expect(lease.canDetach()).toBe(false)
      expect(sent.length).toBe(countBeforeInvalid)
      expect(rejected.at(-1)).toMatchObject({ reason: 'invalid-lease-ms', leaseMs: 60_000 })

      lease.tick(true)
      const countBeforeEmpty = sent.length
      lease.acknowledge({ connectionId: 'connection', requestId: sent.at(-1)!.requestId, ticket: '', leaseMs: 300_000 })
      expect(lease.canDetach()).toBe(false)
      expect(sent.length).toBe(countBeforeEmpty)
      expect(rejected.at(-1)).toMatchObject({ reason: 'invalid-ticket' })

      // No bare console.warn calls and no secret ticket fields in observer events.
      expect(warn).not.toHaveBeenCalled()
      const serialized = JSON.stringify(rejected)
      expect(serialized).not.toContain('secret-too-short')
      expect(serialized).not.toContain('initial-secret')
      lease.stop()
    } finally {
      warn.mockRestore()
    }
  })

  it('rate-limits fast retries on bursts of late/unknown ACKs and sustains sessions beyond 600s', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const sent: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const expired = vi.fn()
    const rejected: ControlLeaseAckRejectedEvent[] = []
    let failNextRequests = 0
    const lease = new ControlLease(
      'connection',
      'initial-secret-ticket',
      p => {
        if (failNextRequests > 0) {
          failNextRequests -= 1
          throw new Error('transient control outage')
        }
        sent.push(p)
      },
      expired,
      { onAckRejected: event => rejected.push(event) },
    )
    lease.start()

    // Initial confirmation at t=0.
    lease.acknowledge({ connectionId: 'connection', requestId: sent.at(-1)!.requestId, ticket: 'ticket-0', leaseMs: 300_000 })
    expect(lease.canDetach()).toBe(true)

    let elapsedMs = 0
    const advance = (ms: number) => {
      vi.advanceTimersByTime(ms)
      elapsedMs += ms
    }

    // 1. Late ACK (> 30s) right after periodic tick already issued a fresh request (at t+30s)
    // is rejected with ageMs without issuing a redundant duplicate request.
    advance(25_000)
    const delayedReqId = sent.at(-1)!.requestId
    advance(31_000)
    const countBeforeLate = sent.length
    lease.acknowledge({ connectionId: 'connection', requestId: delayedReqId, ticket: 'late-secret-ticket', leaseMs: 300_000 })
    expect(sent.length).toBe(countBeforeLate)
    expect(rejected.at(-1)).toMatchObject({ reason: 'late-ack', requestId: delayedReqId })
    expect(rejected.at(-1)!.ageMs).toBeGreaterThanOrEqual(30_000)

    // After the 5s cooldown elapses, a rejected ACK triggers at most ONE fast retry;
    // a burst of repeated stale/unknown ACKs within cooldown must NOT amplify retries.
    advance(5_000)
    const countBeforeBurst = sent.length
    for (let i = 0; i < 6; i += 1) {
      lease.acknowledge({ connectionId: 'connection', requestId: `stale-${i}`, ticket: 'burst-secret-ticket', leaseMs: 300_000 })
    }
    expect(sent.length).toBe(countBeforeBurst + 1)
    expect(rejected.at(-1)).toMatchObject({ reason: 'unknown-request-id', requestId: 'stale-5' })

    // Immediate retry succeeds.
    advance(500)
    lease.acknowledge({ connectionId: 'connection', requestId: sent.at(-1)!.requestId, ticket: 'ticket-after-late', leaseMs: 300_000 })

    // 2. Transient request failure recovers on the next periodic renewal and stays alive.
    failNextRequests = 1
    advance(25_000)
    advance(25_000)
    lease.acknowledge({ connectionId: 'connection', requestId: sent.at(-1)!.requestId, ticket: 'ticket-after-transient', leaseMs: 300_000 })

    // 3. Continue renewing with occasional out-of-order ACKs past 650s (> 600s).
    let round = 0
    while (elapsedMs < 650_000) {
      round += 1
      advance(25_000)
      const pendingId = sent.at(-1)!.requestId
      if (round % 3 === 0) {
        advance(2_000)
        lease.tick(true)
        advance(1_000)
        lease.acknowledge({ connectionId: 'connection', requestId: pendingId, ticket: `ticket-ooo-${round}`, leaseMs: 300_000 })
        advance(1_000)
        lease.acknowledge({ connectionId: 'connection', requestId: sent.at(-1)!.requestId, ticket: `ticket-ooo-latest-${round}`, leaseMs: 300_000 })
      } else {
        advance(1_000)
        lease.acknowledge({ connectionId: 'connection', requestId: pendingId, ticket: `ticket-ok-${round}`, leaseMs: 300_000 })
      }
    }

    expect(elapsedMs).toBeGreaterThanOrEqual(650_000)
    expect(expired).not.toHaveBeenCalled()
    expect(lease.canDetach()).toBe(true)
    expect(lease.remainingMs()).toBeGreaterThan(250_000)

    const serializedEvents = JSON.stringify(rejected)
    expect(serializedEvents).not.toContain('secret-ticket')
    expect(serializedEvents).not.toContain('ticket-')
    lease.stop()
  })

  it('makes start idempotent and never restarts a stopped lease', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const sent: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const expired = vi.fn()
    const lease = new ControlLease('connection', 'initial', p => { sent.push(p) }, expired)

    lease.start()
    lease.start()
    expect(sent).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    lease.acknowledge({ connectionId: 'connection', requestId: sent[0]!.requestId, ticket: 'renewed', leaseMs: 300_000 })
    vi.advanceTimersByTime(25_000)
    expect(sent).toHaveLength(2)

    lease.stop()
    expect(vi.getTimerCount()).toBe(0)
    lease.start()
    expect(sent).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
    expect(lease.canDetach()).toBe(false)
    vi.advanceTimersByTime(300_000)
    expect(expired).not.toHaveBeenCalled()
  })

  it('prunes same-millisecond in-flight requests by sequence so older ACKs cannot remove or downgrade newer ones', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const sent: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const rejected: ControlLeaseAckRejectedEvent[] = []
    const lease = new ControlLease('connection', 'initial', p => { sent.push(p) }, vi.fn(), {
      onAckRejected: event => rejected.push(event),
    })
    lease.start()
    lease.tick(true)
    lease.tick(true)
    expect(sent.map(request => request.requestId)).toEqual(['1', '2', '3'])

    const ack = (requestId: string, ticket: string) => lease.acknowledge({
      connectionId: 'connection', requestId, ticket, leaseMs: 300_000,
    })
    ack('2', 'ticket-2')
    expect(lease.recoveryTicket()).toBe('ticket-2')
    expect(lease.remainingMs()).toBe(300_000)

    ack('1', 'stale-ticket-1')
    expect(rejected.at(-1)).toMatchObject({ reason: 'unknown-request-id', requestId: '1' })
    expect(lease.recoveryTicket()).toBe('ticket-2')

    ack('3', 'ticket-3')
    expect(lease.recoveryTicket()).toBe('ticket-3')
    expect(rejected).toHaveLength(1)
    expect(sent).toHaveLength(3)
    expect(lease.remainingMs()).toBe(300_000)
    lease.stop()
  })
})
