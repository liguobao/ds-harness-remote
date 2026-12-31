import type { IdleUpgradeGuard } from './idle-upgrade.js'
import { randomUUID } from 'node:crypto'
import { compareVersions } from './version-compare.js'
import type { PluginUpdateSnapshot } from './update-check.js'

/** npm package name the official plugin manager uses for this bundle. */
export const REMOTE_PLUGIN_PACKAGE = 'ds-harness-remote'

/**
 * Result of asking the local Host to replace this plugin.
 * `rejected` is a version the registry check did not publish.
 * `manual` means this install cannot use the official online update.
 * `started` means the manager passed its preflight and is replacing the bundle;
 * the caller must return before that replacement unloads this plugin.
 */
export type PluginSelfUpdateResult =
  | { status: 'rejected' }
  | { status: 'submitted' }
  | { status: 'manual' }
  | { status: 'started' }
  | { status: 'failed'; message: string }

/** Official plugin-manager face this plugin needs. Older hosts simply lack it. */
export interface PluginManagerUpdate {
  listBundles(): Promise<unknown>
  updateBundle(name: string, version: string, options: { requestId: string }): Promise<unknown>
}

interface UpdateProgress {
  requestId?: unknown
  step?: unknown
}

interface UpdateChecker {
  snapshot(): PluginUpdateSnapshot | undefined
}

/**
 * Local Desktop upgrade through Harness `pluginManager.updateBundle`.
 *
 * The encrypted Remote channel must not call this: replacing this plugin from
 * a connected device is refused in the Host bridge. Only the loopback control
 * plane on this computer may start it, and only for the version the registry
 * check already published.
 */
export class LocalPluginUpgrade {
  private submitted = false
  private decidedVersion: string | undefined
  private ready = false
  private probeFlight: Promise<void> | undefined
  private startFlight: { guarded: boolean; version: string; task: Promise<PluginSelfUpdateResult> } | undefined

  constructor(
    private readonly checker: UpdateChecker,
    private readonly manager: () => PluginManagerUpdate | undefined,
    private readonly subscribe: (listener: (event: UpdateProgress) => void) => () => void,
    private readonly requestId: () => string = randomUUID,
  ) {}

  /** Registry snapshot, plus `upgrade: 'ready'` once this install is confirmed updatable. */
  snapshot(): PluginUpdateSnapshot | undefined {
    const base = this.checker.snapshot()
    if (base === undefined) return undefined
    if (!this.submitted && compareVersions(base.currentVersion, base.latestVersion) < 0) {
      if (this.decidedVersion !== base.latestVersion) this.probe(base.latestVersion)
      if (this.ready && this.decidedVersion === base.latestVersion) return { ...base, upgrade: 'ready' }
    }
    return base
  }

  /** Only the local scheduler supplies this guard. Missing evidence is never idle. */
  async whenIdle(version: string, guard: IdleUpgradeGuard): Promise<void> {
    if (this.startFlight || this.submitted || this.refusal(version)) return
    try {
      if (guard.inactive() !== true || await guard.scheduleEmpty() !== true || guard.inactive() !== true) return
      await this.start(version, guard)
    } catch {
      // An unavailable service or a torn-down context is not evidence of idle.
    }
  }

  start(version: string, guard?: IdleUpgradeGuard): Promise<PluginSelfUpdateResult> {
    const refused = this.refusal(version)
    if (refused !== undefined) return Promise.resolve(refused)
    if (this.startFlight !== undefined) {
      const current = this.startFlight
      if (guard !== undefined || (!current.guarded && current.version === version)) return current.task
      // A manual request enters through control-runtime (activeControls > 0),
      // which makes an in-flight guarded check fail its idle barrier. Wait for
      // that flight to settle, then re-evaluate instead of returning its refusal.
      return current.task.then(result => {
        if (result.status === 'rejected' || (current.version !== version && result.status !== 'started')) {
          return this.start(version)
        }
        return result
      })
    }
    const task = this.execute(version, guard).finally(() => {
      if (this.startFlight?.task === task) this.startFlight = undefined
    })
    this.startFlight = { guarded: guard !== undefined, version, task }
    return task
  }

  private refusal(version: string): PluginSelfUpdateResult | undefined {
    const current = this.checker.snapshot()
    if (
      current === undefined
      || version !== current.latestVersion
      || compareVersions(current.currentVersion, version) >= 0
    ) return { status: 'rejected' }
    if (this.submitted) return { status: 'submitted' }
    return undefined
  }

  private probe(version: string): void {
    if (this.probeFlight !== undefined) return
    this.probeFlight = this.readReady()
      .then(ready => {
        this.ready = ready
        this.decidedVersion = version
      })
      .finally(() => { this.probeFlight = undefined })
  }

  // Settings must stay usable even when the manager hangs.
  async canAuthorize(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([this.readReady(), new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), 3_000)
        timer.unref?.()
      })])
    } finally {
      clearTimeout(timer)
    }
  }

  private async readReady(): Promise<boolean> {
    try {
      const manager = this.manager()
      if (manager === undefined) return false
      return bundleUpdatable(await manager.listBundles(), REMOTE_PLUGIN_PACKAGE)
    } catch {
      return false
    }
  }

  private async execute(version: string, guard?: IdleUpgradeGuard): Promise<PluginSelfUpdateResult> {
    const manager = this.manager()
    if (manager === undefined) return { status: 'manual' }
    let updatable = false
    try {
      updatable = bundleUpdatable(await manager.listBundles(), REMOTE_PLUGIN_PACKAGE)
    } catch {
      return { status: 'manual' }
    }
    if (!updatable) return { status: 'manual' }

    let replaced = false
    const requestId = this.requestId()
    let dispose = (): void => {}
    const started = new Promise<PluginSelfUpdateResult>(resolve => {
      dispose = this.subscribe(event => {
        if (event.requestId !== requestId) return
        if (event.step === 'removing' || event.step === 'installing') {
          replaced = true
          resolve({ status: 'started' })
        }
      })
    })
    try {
      if (guard && await guard.scheduleEmpty() !== true) return { status: 'rejected' }
      const refused = this.refusal(version)
      if (refused !== undefined) return refused
      if (guard && guard.inactive() !== true) return { status: 'rejected' }
      // A lost response or an early progress event must never cause a second dispatch.
      this.submitted = true
      const settled = manager.updateBundle(REMOTE_PLUGIN_PACKAGE, version, { requestId })
        .then(result => {
          const outcome = classifyUpdateResult(result)
          if (outcome.status === 'failed' && !replaced && isDefinitiveFailure(result)) {
            this.submitted = false
          }
          return outcome
        })
        .catch(() => ({ status: 'failed', message: 'update-failed' }) satisfies PluginSelfUpdateResult)
      return await Promise.race([started, settled])
    } finally {
      dispose()
    }
  }
}

/** Whether one `listBundles` row is this package and officially updatable. */
export function bundleUpdatable(listed: unknown, packageName: string): boolean {
  if (!Array.isArray(listed)) return false
  return listed.some(row => isRecord(row) && row.name === packageName
    // RC.3 names the update source. Never send a registry version to a Git install;
    // consult the legacy boolean only when the new field is absent.
    && (row.update === 'registry' || (row.update === undefined && row.updatable === true)))
}

function isDefinitiveFailure(result: unknown): boolean {
  return isRecord(result) && isRecord(result.result) && result.result.application === 'failed'
}

function classifyUpdateResult(result: unknown): PluginSelfUpdateResult {
  if (!isRecord(result) || !isRecord(result.result)) return { status: 'failed', message: 'update-failed' }
  const application = result.result.application
  if (application === 'applied' || application === 'restart-required') return { status: 'started' }
  return { status: 'failed', message: failureMessage(result.result.error) }
}

function failureMessage(error: unknown): string {
  if (!isRecord(error)) return 'update-failed'
  const code = typeof error.code === 'string' && error.code.length > 0 && error.code.length <= 80
    ? error.code
    : 'update-failed'
  const diagnostic = typeof error.diagnostic === 'string'
    ? error.diagnostic.replace(/\s+/g, ' ').trim().slice(0, 180)
    : ''
  return diagnostic === '' ? code : `${code}: ${diagnostic}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
