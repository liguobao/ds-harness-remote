import type { ClientLiveTransportUpgrader } from '@ds-harness-remote/client-core'
import { connectionLog } from './connection-log'

const RETRY_MS = [30_000, 120_000, 300_000, 900_000] as const

export interface UpgradeRoute {
  preferLan: boolean
  cooldownUntil?: number
}

/** Owned by one authenticated Relay carrier. Healthy probes drive retries,
 * so there is no timer that can outlive a connection or wake a sleeping app. */
export class RelayUpgrade {
  private failures = 0
  private nextAttempt: number
  private flight?: Promise<boolean>
  private route: UpgradeRoute
  private paused = false

  constructor(
    private readonly upgrader: Pick<ClientLiveTransportUpgrader, 'promote' | 'currentMode'>,
    route: UpgradeRoute,
    private readonly canAttempt: () => boolean,
    private readonly hasIceProvider: boolean,
  ) {
    this.route = route
    this.nextAttempt = route.cooldownUntil ?? 0
    if (this.nextAttempt > Date.now()) {
      connectionLog('upgrade-probe', { phase: 'cooldown', delayMs: this.nextAttempt - Date.now() })
    }
  }

  /** Route changes reset failure backoff, but respect the destination's cooldown. */
  check(route?: UpgradeRoute): Promise<boolean> {
    if (route && route.preferLan !== this.route.preferLan) {
      this.route = route
      this.failures = 0
      this.nextAttempt = route.cooldownUntil ?? 0
      connectionLog('upgrade-probe', { phase: 'route-change', preferLan: route.preferLan, delayMs: Math.max(0, this.nextAttempt - Date.now()) })
    }
    if (this.flight) return this.flight
    const mode = this.upgrader.currentMode
    // After a successful upgrade, only an explicit route/resume check may
    // request a higher tier (e.g. P2P -> LAN). Never poll an active direct leg.
    if (mode === 'LAN' || (!route && mode !== 'Relay') || Date.now() < this.nextAttempt) return Promise.resolve(false)
    if (!this.canAttempt()) {
      if (!this.paused) connectionLog('upgrade-probe', { phase: 'paused' })
      this.paused = true
      return Promise.resolve(false)
    }
    this.paused = false
    this.flight = this.run(this.route).finally(() => { this.flight = undefined })
    return this.flight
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
      this.nextAttempt = 0
    } else {
      const delayMs = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)]!
      this.failures++
      this.nextAttempt = Date.now() + delayMs
      connectionLog('upgrade-probe', { phase: 'backoff', attempt, delayMs })
    }
    return promoted
  }
}
