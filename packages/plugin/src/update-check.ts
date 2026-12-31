import { compareVersions } from './version-compare.js'
import type { FetchImplementation } from './server-api.js'
import type { SafeLogger } from './logging.js'
import { PLUGIN_VERSION } from './version.js'

/**
 * Update state published through the control-plane `status` payload. It is
 * kept after every successful registry check, even when the local version is
 * current, because the client also marks remote Hosts running an older
 * plugin than the selected channel.
 */
export interface PluginUpdateSnapshot {
  currentVersion: string
  latestVersion: string
  checkedAt: number
  /**
   * Present when this Desktop install is a registry bundle the official plugin
   * manager can replace. Absent for GitHub, path, and other non-registry installs.
   */
  upgrade?: 'ready' | 'submitted'
}

/** dist-tags endpoints raced in parallel; the mirror backs up the official registry. */
const DIST_TAG_URLS = [
  'https://registry.npmjs.org/-/package/ds-harness-remote/dist-tags',
  'https://registry.npmmirror.com/-/package/ds-harness-remote/dist-tags',
]
const FETCH_TIMEOUT_MS = 10_000
const RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
type Channel = 'stable' | 'preview'

function validVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/.exec(value)
  return match !== null && match.slice(1, 4).every(n => Number.isSafeInteger(Number(n)))
    && !match[4]?.split('.').some(n => /^\d+$/.test(n) && (/^0\d/.test(n) || !Number.isSafeInteger(Number(n))))
}

export class PluginUpdateChecker {
  private state?: { channel: Channel; snapshot: PluginUpdateSnapshot }
  private timer?: ReturnType<typeof setTimeout>
  private flight?: { channel: Channel; task: Promise<boolean> }
  private failures = 0
  private stopped = false

  constructor(
    private readonly logger: SafeLogger,
    private readonly fetchImplementation: FetchImplementation = fetch,
    private readonly channel: () => Channel = () => 'stable',
  ) {}

  snapshot(): PluginUpdateSnapshot | undefined {
    return !this.stopped && this.state?.channel === this.channel() ? this.state.snapshot : undefined
  }

  start(onChecked: (version: string) => Promise<void>): void {
    if (this.stopped || this.timer !== undefined) return
    const schedule = (delay: number): void => {
      if (this.stopped) return
      this.timer = setTimeout(() => { void tick() }, delay)
      this.timer.unref?.()
    }
    const tick = async (): Promise<void> => {
      try {
        const success = await this.check()
        this.failures = success ? 0 : this.failures + 1
        const state = this.snapshot()
        if (success && state && compareVersions(state.currentVersion, state.latestVersion) < 0) {
          await onChecked(state.latestVersion)
        }
      } catch {
        this.logger.debug('plugin update unavailable')
      } finally {
        schedule(this.failures === 0 ? RECHECK_INTERVAL_MS
          : Math.min(RECHECK_INTERVAL_MS, 15 * 60_000 * 2 ** (this.failures - 1)))
      }
    }
    schedule(90_000)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  check(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false)
    const channel = this.channel()
    if (this.flight?.channel === channel) return this.flight.task
    const task = this.fetchLatestVersion(channel).then(latest => {
      if (this.stopped || this.flight?.task !== task || channel !== this.channel() || latest === undefined) return false
      this.state = { channel, snapshot: { currentVersion: PLUGIN_VERSION, latestVersion: latest, checkedAt: Date.now() } }
      return true
    }).finally(() => {
      if (this.flight?.task === task) this.flight = undefined
    })
    this.flight = { channel, task }
    return task
  }

  /**
   * Race every dist-tags endpoint in parallel: the first valid answer wins, so
   * a network that stalls the official registry does not wait out its timeout
   * before the mirror is consulted.
   */
  private fetchLatestVersion(channel: Channel): Promise<string | undefined> {
    return new Promise(resolve => {
      let pending = DIST_TAG_URLS.length
      let settled = false
      const settle = (latest: string | undefined): void => {
        if (settled) return
        if (latest !== undefined) {
          settled = true
          resolve(latest)
          return
        }
        pending -= 1
        if (pending === 0) resolve(undefined)
      }
      // An empty source list must still resolve, or the shared in-flight
      // promise would hang and block every later check.
      if (pending === 0) { settle(undefined); return }
      for (const url of DIST_TAG_URLS) {
        this.fetchDistTags(url, channel).then(settle, () => settle(undefined))
      }
    })
  }

  private async fetchDistTags(url: string, channel: Channel): Promise<string | undefined> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    timeout.unref?.()
    try {
      const response = await this.fetchImplementation(url, {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`dist-tags responded ${response.status}`)
      const tags = await response.json() as Record<string, unknown>
      if (channel === 'stable') {
        return validVersion(tags.latest) && !tags.latest.includes('-') ? tags.latest : undefined
      }
      return [tags.latest, tags.next, tags.beta, tags.rc, tags.alpha]
        .filter(validVersion).sort(compareVersions).at(-1)
    } finally {
      clearTimeout(timeout)
    }
  }
}
