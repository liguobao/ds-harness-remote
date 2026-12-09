export interface ControlLeaseAck { connectionId: string; requestId: string; ticket: string; leaseMs: number }

export type ControlLeaseAckRejectionReason =
  | 'lease-inactive'
  | 'connection-mismatch'
  | 'invalid-lease-ms'
  | 'invalid-ticket'
  | 'unknown-request-id'
  | 'late-ack'

export interface ControlLeaseAckRejectedEvent {
  reason: ControlLeaseAckRejectionReason
  connectionId: string
  requestId: string
  leaseMs?: number
  ageMs?: number
  remainingMs?: number
}

export interface ControlLeaseOptions {
  /** Optional observer for rejected or late ACKs; never receives tickets, credentials, IPs, or payloads. */
  onAckRejected?: (event: ControlLeaseAckRejectedEvent) => void
}

interface InFlightLeaseRequest {
  id: string
  seq: number
  mono: number
  wall: number
}

const ACK_WINDOW_MS = 30_000
const WEBRTC_LEASE_MS = 300_000
const RENEW_INTERVAL_MS = 25_000
const MAX_IN_FLIGHT_REQUESTS = 16
const REJECTED_ACK_RETRY_COOLDOWN_MS = 5_000

/** A connection authorization deadline; socket activity alone never renews it. */
export class ControlLease {
  private confirmed = false
  private stopped = false
  private readonly inFlight = new Map<string, InFlightLeaseRequest>()
  private latestSent?: InFlightLeaseRequest
  private deadline?: { mono: number; wall: number }
  private sequence = 0
  private timer?: ReturnType<typeof setInterval>
  private lastRequest = -Infinity
  private lastRejectedRetryMono = -Infinity
  private retrying = false

  constructor(
    readonly connectionId: string,
    private ticket: string,
    private readonly request: (payload: { connectionId: string; requestId: string; ticket: string }) => void,
    private readonly expired: () => void,
    private readonly options?: ControlLeaseOptions,
  ) {}

  start(): void {
    if (this.stopped || this.timer !== undefined) return
    this.timer = setInterval(() => this.tick(), 1_000)
    // Bound first confirmation too, but it never permits detached operation.
    this.deadline = { mono: performance.now() + WEBRTC_LEASE_MS, wall: Date.now() + WEBRTC_LEASE_MS }
    this.tick(true)
  }

  valid(): boolean {
    if (this.stopped) return false
    const d = this.deadline
    if (d && (performance.now() >= d.mono || Date.now() >= d.wall)) {
      this.stop()
      this.expired()
      return false
    }
    return true
  }

  remainingMs(): number | undefined {
    if (!this.confirmed || this.stopped || !this.deadline) return undefined
    return Math.max(0, Math.min(this.deadline.mono - performance.now(), this.deadline.wall - Date.now()))
  }

  canDetach(): boolean { return this.confirmed && this.valid() }
  recoveryTicket(): string | undefined { return this.canDetach() ? this.ticket : undefined }

  tick(force = false): void {
    if (!this.valid()) return
    const mono = performance.now()
    const wall = Date.now()
    // A recovered control socket needs its own request. On the same socket,
    // keep the latest pending ID for the entire window in which its ACK is valid.
    if (!force && this.latestSent && mono - this.latestSent.mono < ACK_WINDOW_MS && wall - this.latestSent.wall < ACK_WINDOW_MS) return
    if (!force && mono - this.lastRequest < RENEW_INTERVAL_MS) return
    const seq = ++this.sequence
    const sent: InFlightLeaseRequest = { id: String(seq), seq, mono, wall }
    this.lastRequest = mono
    try {
      this.request({ connectionId: this.connectionId, requestId: sent.id, ticket: this.ticket })
      this.recordInFlight(sent)
    } catch { /* Keep the existing deadline while control is unavailable. */ }
  }

  acknowledge(ack: ControlLeaseAck): void {
    if (!this.valid()) {
      this.reportRejected({
        reason: 'lease-inactive',
        connectionId: ack.connectionId,
        requestId: ack.requestId,
        leaseMs: ack.leaseMs,
      })
      return
    }
    if (ack.connectionId !== this.connectionId) {
      this.reportRejected({
        reason: 'connection-mismatch',
        connectionId: ack.connectionId,
        requestId: ack.requestId,
        remainingMs: this.remainingMs(),
      })
      return
    }
    if (ack.leaseMs !== WEBRTC_LEASE_MS) {
      this.removeInFlight(ack.requestId)
      this.reportRejected({
        reason: 'invalid-lease-ms',
        connectionId: this.connectionId,
        requestId: ack.requestId,
        leaseMs: ack.leaseMs,
        remainingMs: this.remainingMs(),
      })
      return
    }
    if (typeof ack.ticket !== 'string' || ack.ticket.length === 0) {
      this.removeInFlight(ack.requestId)
      this.reportRejected({
        reason: 'invalid-ticket',
        connectionId: this.connectionId,
        requestId: ack.requestId,
        leaseMs: ack.leaseMs,
        remainingMs: this.remainingMs(),
      })
      return
    }
    const sent = this.inFlight.get(ack.requestId)
    if (!sent) {
      this.reportRejected({
        reason: 'unknown-request-id',
        connectionId: this.connectionId,
        requestId: ack.requestId,
        leaseMs: ack.leaseMs,
        remainingMs: this.remainingMs(),
      })
      this.retryAfterRejection()
      return
    }
    const monoAge = performance.now() - sent.mono
    const wallAge = Date.now() - sent.wall
    // Late replies cannot create a fresh five-minute window.
    if (monoAge >= ACK_WINDOW_MS || wallAge >= ACK_WINDOW_MS) {
      this.removeInFlight(sent.id)
      this.reportRejected({
        reason: 'late-ack',
        connectionId: this.connectionId,
        requestId: ack.requestId,
        leaseMs: ack.leaseMs,
        ageMs: Math.round(Math.max(monoAge, wallAge)),
        remainingMs: this.remainingMs(),
      })
      this.retryAfterRejection()
      return
    }
    // Prune this request and any older in-flight entries by monotonic integer sequence
    // so same-millisecond performance.now() quantization can never prune a newer request.
    for (const [id, entry] of this.inFlight) {
      if (entry.seq <= sent.seq) this.inFlight.delete(id)
    }
    if (this.latestSent && !this.inFlight.has(this.latestSent.id)) {
      this.latestSent = undefined
    }
    const wasConfirmed = this.confirmed
    this.ticket = ack.ticket
    this.confirmed = true
    const nextMono = sent.mono + WEBRTC_LEASE_MS
    const nextWall = sent.wall + WEBRTC_LEASE_MS
    this.deadline = wasConfirmed && this.deadline
      ? { mono: Math.max(this.deadline.mono, nextMono), wall: Math.max(this.deadline.wall, nextWall) }
      : { mono: nextMono, wall: nextWall }
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = undefined
    this.latestSent = undefined
    this.inFlight.clear()
  }

  private recordInFlight(sent: InFlightLeaseRequest): void {
    this.inFlight.set(sent.id, sent)
    this.latestSent = sent
    while (this.inFlight.size > MAX_IN_FLIGHT_REQUESTS) {
      const oldest = this.inFlight.keys().next().value
      if (oldest === undefined) break
      this.inFlight.delete(oldest)
    }
  }

  private removeInFlight(requestId: string): void {
    this.inFlight.delete(requestId)
    if (this.latestSent?.id === requestId) {
      this.latestSent = undefined
    }
  }

  private retryAfterRejection(): void {
    if (this.retrying || !this.valid()) return
    const mono = performance.now()
    if (mono - this.lastRequest < REJECTED_ACK_RETRY_COOLDOWN_MS) return
    if (mono - this.lastRejectedRetryMono < REJECTED_ACK_RETRY_COOLDOWN_MS) return
    this.lastRejectedRetryMono = mono
    this.retrying = true
    try {
      this.tick(true)
    } finally {
      this.retrying = false
    }
  }

  private reportRejected(event: ControlLeaseAckRejectedEvent): void {
    try {
      this.options?.onAckRejected?.(event)
    } catch {
      /* diagnostic hooks must not affect lease state */
    }
  }
}
