import type { ConnectionSnapshot, TransportPreference } from '../types'
import { connectionLog } from './connection-log'
import type { AndroidRemoteRuntime } from './remote-runtime'

/** A stalled read or a network handoff alone does not establish carrier loss. */
export async function checkCarrierHealth(
  connection: Pick<AndroidRemoteRuntime, 'checkHealth'>,
  current: () => boolean,
  fresh: boolean,
  timeoutMs = 2_000,
) {
  const healthy = await connection.checkHealth(timeoutMs, { fresh }).catch(() => false)
  if (!current()) return
  if (healthy) return { healthy, attempt: 1 }
  // Only authenticated progress can buy a third read. Reserve at most 12s
  // across the two independent probes and that optional recheck.
  const progressTimeoutMs = Math.max(0, 12_000 - 2 * timeoutMs)
  const confirmed = await connection.checkHealth(timeoutMs, { confirm: true, progressTimeoutMs }).catch(() => false)
  if (current()) return { healthy: confirmed, attempt: 2 }
}

interface RecoveryState {
  connection: Omit<ConnectionSnapshot, 'stats'> & { stats: { mode: string } }
  selectedDevice?: { deviceId: string }
  reauthRequired: boolean
  transportPreference: TransportPreference
}

// Only a lost WebRTC leg gets the immediate Relay fallback. A gateway can
// disconnect many devices together, including on the first attempt.
const WARM_RETRY_CAPS_MS = [5_000, 8_000, 12_000, 16_000, 30_000, 45_000, 60_000, 60_000]
const RETRY_DELAYS_MS = [0, 1_000, 3_000, 8_000, 15_000, 30_000, 30_000, 60_000]
// When the Server explicitly reports HOST_OFFLINE / DEVICE_OFFLINE, skip the
// 0ms P2P->Relay fast-retry and use jittered exponential backoff.
const HOST_OFFLINE_RETRY_DELAYS_MS = [3_000, 6_000, 12_000, 24_000, 30_000, 60_000, 60_000, 60_000]
/**
 * A connection that never established gets fewer, faster retries: the first
 * attempt already waited out its WebRTC budget, and every retry runs the
 * full handshake. Only the first retry can take the Relay shortcut.
 */
const FIRST_CONNECT_RETRY_COUNT = 2
// Android retains one service for at most three background attempts. Spread
// their start times across a rolling outage, independent of foreground retries.
const BACKGROUND_WINDOWS_MS = [[5_000, 20_000], [75_000, 105_000], [185_000, 215_000]] as const
const BACKGROUND_DEADLINE_MS = 240_000
const FOREGROUND_STABLE_MS = 5_000
const BACKGROUND_STABLE_MS = 30_000
const LATE_TIMER_MS = 10_000

/** Recover a previously connected Host while its runtime is retained; never replay a mutation. */
export class ForegroundConnectionRecovery {
  private active = false
  private background = false
  private backgroundAttempts = 0
  private backgroundStartedAt?: number
  private connectedSince?: number
  private networkAvailable = true
  private hostId?: string
  private armed = false
  private quickRelayUsed = false
  private attempts = 0
  private lastMode = 'Disconnected'
  private timer?: ReturnType<typeof setTimeout>
  private retryDueAt?: number
  private inFlight = false
  private exhausted = false

  constructor(
    private readonly read: () => RecoveryState,
    private readonly reconnect: (options: { forceRelay?: boolean }) => Promise<boolean>,
    private readonly onExhausted: () => void = () => undefined,
  ) {}

  setNetworkAvailable(available: boolean, routeChanged = false): void {
    if (this.networkAvailable === available && (!routeChanged || this.background)) return
    const restored = !this.networkAvailable && available
    this.networkAvailable = available
    connectionLog('network-change', { available, routeChanged, background: this.background })
    // A live route change is not an outage. Repeated handoffs must not
    // push an already scheduled retry into the future.
    if (!available || restored) this.cancelTimer()
    if (routeChanged && available && !this.background && this.retryDueAt !== undefined) {
      const { connection, selectedDevice } = this.read()
      if (connection.errorCode === 'HOST_OFFLINE' || connection.errorCode === 'DEVICE_OFFLINE') return
      const delayMs = Math.round(1_000 + Math.random() * 8_000)
      if (selectedDevice && Date.now() + delayMs < this.retryDueAt) {
        this.cancelTimer()
        this.schedule(selectedDevice.deviceId, delayMs)
      }
      return
    }
    this.update(restored)
  }

  setBackground(background: boolean): void {
    if (background === this.background) return
    this.background = background
    this.backgroundAttempts = 0
    this.backgroundStartedAt = undefined
    this.cancelTimer()
    if (!background) {
      this.attempts = 0
      this.exhausted = false
    }
    this.update()
  }

  setActive(active: boolean): void {
    if (this.active === active) return
    this.active = active
    if (active) {
      // Returning to the foreground is a fresh chance (new network, better
      // signal): re-arm even after the previous cycle exhausted itself.
      this.attempts = 0
      this.exhausted = false
      this.cancelTimer()
    }
    this.update()
  }

  update(networkRestored = false): void {
    const state = this.read()
    const hostId = state.selectedDevice?.deviceId
    let reset = false
    if (hostId !== this.hostId || state.connection.phase === 'disconnected' || state.reauthRequired) {
      this.cancelTimer()
      this.hostId = hostId
      this.connectedSince = undefined
      this.backgroundAttempts = 0
      this.backgroundStartedAt = undefined
      this.armed = false
      this.quickRelayUsed = false
      this.attempts = 0
      this.exhausted = false
      reset = true
    }
    if (state.reauthRequired) return
    // A session read can initiate the shortcut outside this retry loop. A
    // foreground wake resets timing, but must not spend the shortcut twice.
    if (state.connection.quickRelay) this.quickRelayUsed = true
    if (state.connection.phase === 'connected') {
      this.connectedSince ??= Date.now()
      this.armed = true
      this.quickRelayUsed = false
      // A new carrier owns its own service release, even if a low-frequency
      // probe succeeded after exhaustion. Keep the actual counters intact.
      this.exhausted = false
      this.lastMode = state.connection.stats.mode
    } else if (this.connectedSince !== undefined) {
      // A usable foreground carrier ends the previous outage. Keep one
      // jittered step for rapid flaps, without refilling the Android budget.
      const uptime = Date.now() - this.connectedSince
      if (!this.background) this.attempts = uptime >= FOREGROUND_STABLE_MS ? 0 : Math.min(this.attempts, 1)
      if (uptime >= BACKGROUND_STABLE_MS) {
        this.backgroundAttempts = 0
        this.backgroundStartedAt = undefined
        this.attempts = 0
        this.exhausted = false
      }
      this.connectedSince = undefined
    }
    // A reset means the lifecycle changed (new host, logout, sign-out): this
    // call must not schedule a retry for state that no longer applies.
    if (reset) return
    if (!this.active || hostId === undefined || state.connection.phase !== 'offline'
      || state.connection.retryable === false) {
      this.cancelTimer()
      // A refused (non-retryable) offline state has no retry owner; still
      // release the retained native service exactly once.
      if (this.active && state.connection.phase === 'offline'
        && state.connection.retryable === false) this.exhaust()
      return
    }
    if (this.timer !== undefined || this.inFlight) return
    if (this.background) {
      // A cold failure has no established foreground service to retain.
      if (!this.armed || this.exhausted) { this.exhaust(); return }
      this.backgroundStartedAt ??= Date.now()
      const elapsed = Math.max(0, Date.now() - this.backgroundStartedAt)
      const window = BACKGROUND_WINDOWS_MS[this.backgroundAttempts]
      if (!window || elapsed >= BACKGROUND_DEADLINE_MS) { this.exhaust(); return }
      const [start, end] = window
      // A delayed timer or a network return must not fire all missed attempts at once.
      // Expedite a real network return, but reserve the final slot for a late
      // Host even if the radio flaps repeatedly early in the outage.
      const expedite = networkRestored && (this.backgroundAttempts < BACKGROUND_WINDOWS_MS.length - 1 || elapsed >= start)
      const delay = expedite ? 1_000 + Math.random() * 9_000
        : Math.max(1_000, start - elapsed) + Math.random() * (end - start)
      const remaining = BACKGROUND_DEADLINE_MS - elapsed
      if (!this.networkAvailable || delay >= remaining) {
        connectionLog('recovery', { phase: 'paused', background: true, available: this.networkAvailable, delayMs: remaining })
        this.timer = setTimeout(() => { this.timer = undefined; this.exhaust() }, remaining)
        return
      }
      this.schedule(hostId, Math.round(delay))
      return
    }
    if (!this.networkAvailable) return
    // Previously connected hosts use the full ladder. A cold connection
    // gets only two chances to recover.
    const hostOffline = state.connection.errorCode === 'HOST_OFFLINE' || state.connection.errorCode === 'DEVICE_OFFLINE'
    const maxAttempts = this.armed ? RETRY_DELAYS_MS.length : FIRST_CONNECT_RETRY_COUNT
    if (this.attempts >= maxAttempts) {
      this.exhaust()
      // If a previously connected Host remains in any retryable offline state,
      // keep a low-frequency probe (60s jittered for HOST_OFFLINE/DEVICE_OFFLINE,
      // 120s with jitter for other transport failures) so prolonged Host/Server
      // outages recover automatically without manual intervention.
      if (!this.armed) return
    }
    const baseDelay = this.attempts >= maxAttempts
      ? (hostOffline ? 60_000 : 120_000)
      : ((hostOffline ? HOST_OFFLINE_RETRY_DELAYS_MS : RETRY_DELAYS_MS)[this.attempts] ?? 60_000)
    const fastRelay = this.armed && !state.connection.errorCode
      && ['P2P', 'LAN', 'TURN'].includes(this.lastMode)
    let delayMs: number
    // Previously connected foreground devices recover short Server outages
    // quickly; sustained failures still grow to the existing low-frequency probe.
    if (this.armed && this.attempts < maxAttempts && !(fastRelay && this.attempts === 0)) {
      delayMs = networkRestored && !hostOffline ? 500 + Math.random() * 1_000
        : this.attempts === 0 ? 1_000 + Math.random() * 4_000
          : WARM_RETRY_CAPS_MS[this.attempts]! * (0.5 + Math.random() * 0.5)
    } else if (hostOffline) delayMs = baseDelay * (0.5 + Math.random() * 0.5)
    // A confirmed local network return is a fresh route, not evidence of a
    // fleet-wide gateway outage. Keep a short stagger without resetting the
    // retry budget or bypassing explicit Host-offline backoff.
    else if (networkRestored && this.armed) delayMs = 500 + Math.random() * 1_000
    else if (networkRestored || (baseDelay === 0 && !fastRelay)) delayMs = 1_000 + Math.random() * 8_000
    else delayMs = baseDelay * (0.75 + Math.random() * 0.5)
    this.schedule(hostId, Math.round(delayMs))
  }

  private schedule(hostId: string, delayMs: number): void {
    const dueAt = Date.now() + delayMs
    this.retryDueAt = dueAt
    const attempt = (this.background ? this.backgroundAttempts : this.attempts) + 1
    connectionLog('recovery', { phase: 'scheduled', background: this.background, attempt, delayMs, code: this.read().connection.errorCode })
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.retryDueAt = undefined
      // Recheck after the delay: logout, manual connection or a Host change
      // must not be overtaken by an old recovery callback.
      const current = this.read()
      if (!this.active || !this.networkAvailable || current.selectedDevice?.deviceId !== hostId
        || current.connection.phase !== 'offline' || current.connection.retryable === false || current.reauthRequired) return
      const now = Date.now()
      if (this.backgroundStartedAt !== undefined && now - this.backgroundStartedAt >= BACKGROUND_DEADLINE_MS) {
        this.exhaust()
        return
      }
      // OS suspension can deliver an entire jitter window in one tick.
      // Spread that slot again without spending a dial or moving the deadline.
      if (now - dueAt >= LATE_TIMER_MS) {
        connectionLog('recovery', { phase: 'delayed', background: this.background, attempt, lateMs: now - dueAt })
        const remaining = this.backgroundStartedAt === undefined ? Infinity
          : this.backgroundStartedAt + BACKGROUND_DEADLINE_MS - now
        this.schedule(hostId, Math.min(remaining, Math.round(1_000 + Math.random() * 9_000)))
        return
      }
      if (this.background) this.backgroundAttempts += 1
      this.attempts += 1
      // After one shortcut allow the full route table, including on the
      // low-frequency probes. A control fault is not proof of RTC failure.
      const forceRelay = current.transportPreference === 'auto' && this.attempts === 1 && !this.quickRelayUsed
        && (!this.armed || (!current.connection.errorCode && this.lastMode !== 'Relay'))
      if (forceRelay) this.quickRelayUsed = true
      const probing = this.exhausted
      this.inFlight = true
      connectionLog('recovery', { phase: 'starting', background: this.background, attempt, lateMs: Math.max(0, now - dueAt), forceRelay })
      void this.reconnect({ ...(forceRelay ? { forceRelay: true } : {}) })
        .catch(() => false)
        .finally(() => {
          this.inFlight = false
          // A low-frequency probe can start a new service before discovery
          // fails. The original release happened before this service existed.
          const latest = this.read()
          if (probing && this.exhausted && latest.connection.phase === 'offline'
            && latest.selectedDevice?.deviceId === hostId) this.onExhausted()
          this.update()
        })
    }, delayMs)
  }

  private exhaust(): void {
    if (this.exhausted) return
    this.exhausted = true
    connectionLog('recovery', { phase: 'exhausted', background: this.background,
      attempt: this.background ? this.backgroundAttempts : this.attempts, retryable: this.read().connection.retryable })
    this.onExhausted()
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.retryDueAt = undefined
  }
}
