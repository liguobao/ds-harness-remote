import type { ClientLiveTransportUpgrader } from '@ds-harness-remote/client-core'
import { connectionLog } from './connection-log'

const RETRY_MS = [15_000, 30_000, 60_000, 120_000] as const

export interface UpgradeRoute {
  preferLan: boolean
}

/** Owned by one authenticated Relay carrier. Healthy probes drive retries,
 * so there is no timer that can outlive a connection or wake a sleeping app. */
export class RelayUpgrade {
  private failures = 0
  private nextAttempt = 0
  private backoffStep = 0
  private flight?: Promise<boolean>
  private route: UpgradeRoute
  private paused = false
  private routePending = false

  constructor(
    private readonly upgrader: Pick<ClientLiveTransportUpgrader, 'promote' | 'currentMode'>,
    route: UpgradeRoute,
    private readonly canAttempt: () => boolean,
    private readonly hasIceProvider: boolean,
    deferFirstProbe = false,
    private readonly onRetryScheduled?: (dueAt: number) => void,
  ) {
    this.route = route
    if (deferFirstProbe) {
      this.nextAttempt = Date.now() + RETRY_MS[0]
      this.backoffStep = 1
      connectionLog('upgrade-probe', { phase: 'cooldown', delayMs: RETRY_MS[0] })
    }
  }

  /** Advance the existing health check only while a foreground Relay can upgrade. */
  get probeDueAt(): number | undefined {
    return this.nextAttempt > Date.now() && this.upgrader.currentMode === 'Relay' && this.canAttempt()
      ? this.nextAttempt : undefined
  }

  /** A confirmed route change starts fresh, even during the first delay. */
  check(route?: UpgradeRoute): Promise<boolean> {
    if (route && route.preferLan !== this.route.preferLan) {
      this.route = { ...route }
      this.routePending = true
      this.failures = 0
      this.backoffStep = 0
      this.nextAttempt = 0
      connectionLog('upgrade-probe', { phase: 'route-change', preferLan: route.preferLan, delayMs: 0 })
    }
    if (this.flight) return this.flight
    const mode = this.upgrader.currentMode
    if (mode === 'LAN' || (mode === 'P2P' && !this.route.preferLan)) {
      this.routePending = false
      return Promise.resolve(false)
    }
    // Preserve a changed route while backgrounded, even if the
    // previous attempt has already promoted Relay to TURN or P2P.
    if ((!route && !this.routePending && mode !== 'Relay') || Date.now() < this.nextAttempt) return Promise.resolve(false)
    if (!this.canAttempt()) {
      if (!this.paused) connectionLog('upgrade-probe', { phase: 'paused' })
      this.paused = true
      return Promise.resolve(false)
    }
    this.paused = false
    this.routePending = false
    this.flight = this.runAndFollowRoute(this.route)
    return this.flight
  }

  private async runAndFollowRoute(route: UpgradeRoute): Promise<boolean> {
    let promoted: boolean
    try {
      promoted = await this.run(route)
    } finally {
      this.flight = undefined
    }
    // Multiple handoffs during negotiation coalesce to the latest route.
    if (!this.routePending) return promoted
    const followUp = await this.check()
    return followUp || promoted
  }

  private async run(route: UpgradeRoute): Promise<boolean> {
    const attempt = this.failures + 1
    const tryPath = async (preferLan: boolean) => {
      connectionLog('upgrade-probe', { phase: 'starting', attempt, preferLan })
      try {
        return await this.upgrader.promote({ preferLan })
      } catch {
        // Native RTC construction may throw before the upgrader emits telemetry.
        connectionLog('upgrade-probe', { phase: 'failed', attempt, preferLan })
        return false
      }
    }
    let promoted = await tryPath(route.preferLan)
    // Wi-Fi does not imply the Host is on this LAN. The LAN-only attempt
    // skips the ICE provider, so use a fresh attempt with STUN/TURN enabled.
    if (!promoted && route.preferLan && this.hasIceProvider && this.upgrader.currentMode === 'Relay'
      && this.route === route && this.canAttempt()) {
      promoted = await tryPath(false)
    }
    if (route !== this.route || !this.canAttempt()) return promoted
    if (promoted) {
      this.failures = 0
      this.backoffStep = 0
      this.nextAttempt = 0
    } else {
      const delayMs = RETRY_MS[this.backoffStep]!
      this.backoffStep = Math.min(this.backoffStep + 1, RETRY_MS.length - 1)
      this.failures++
      this.nextAttempt = Date.now() + delayMs
      this.onRetryScheduled?.(this.nextAttempt)
      connectionLog('upgrade-probe', { phase: 'backoff', attempt, delayMs })
    }
    return promoted
  }
}
