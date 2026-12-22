import type { SessionTarget } from '../remote-session-tools.js'

export type State = 'running' | 'failed' | 'idle' | 'needs_user_input' | 'unknown' | 'unavailable'
export type Target = Omit<SessionTarget, 'sessionId'> & { sessionId?: string }
export const keyOf = (t: Target) => JSON.stringify([t.hostId, t.backend, t.workspaceId, t.sessionId])
export type Observation = { target: SessionTarget; status: State; confirmed?: number; offline: boolean }
type Job = Observation & { due: number; delay: number; waiting: boolean; batch?: AbortController }
type Snapshot = SessionTarget & { status: State }

/** A slow host never holds the scheduler. Removed and refreshed targets retire the old job by identity. */
export class AgentWatch {
  readonly jobs = new Map<string, Job>()
  private timer?: ReturnType<typeof setTimeout>
  constructor(
    private readonly wait: (targets: SessionTarget[], timeoutMs: number, signal?: AbortSignal) => Promise<{ sessions: Snapshot[] }>,
    private readonly changed: (observation: Observation, previous: State) => void,
  ) {}

  follow(target: SessionTarget, refresh = false): void {
    const key = keyOf(target)
    const old = this.jobs.get(key)
    if (old && !refresh) return
    if (old) this.retire(key)
    this.jobs.set(key, { target, status: old?.status ?? 'unknown', confirmed: old?.confirmed,
      offline: old?.offline ?? false, due: 0, delay: 0, waiting: false })
    this.schedule()
  }

  remove(target: SessionTarget): void {
    this.retire(keyOf(target))
    this.schedule()
  }

  /** Trigger a read-only refresh for idle/offline/settled targets without tearing down active long waits. */
  refreshAll(): void {
    let changed = false
    for (const job of this.jobs.values()) {
      if (job.batch) continue
      job.due = 0
      job.waiting = false
      changed = true
    }
    if (changed) this.schedule()
  }

  private retire(key: string): void {
    const batch = this.jobs.get(key)?.batch
    this.jobs.delete(key)
    // A batch shares one request. Keep it alive while any sibling still needs it.
    if (batch && ![...this.jobs.values()].some(job => job.batch === batch)) batch.abort()
  }

  close(): void {
    for (const job of this.jobs.values()) job.batch?.abort()
    this.jobs.clear()
    clearTimeout(this.timer)
  }

  private schedule(): void {
    clearTimeout(this.timer)
    const due = Math.min(...Array.from(this.jobs.values(), job => job.due))
    if (Number.isFinite(due)) this.timer = setTimeout(() => this.tick(), Math.max(0, due - Date.now()))
  }

  private tick(): void {
    const groups = new Map<string, Job[]>()
    for (const job of this.jobs.values()) {
      if (job.due > Date.now()) continue
      job.due = Infinity
      const key = JSON.stringify([job.target.hostId, job.waiting])
      const group = groups.get(key) ?? []
      group.push(job)
      groups.set(key, group)
    }
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += 8) void this.sample(group.slice(i, i + 8))
    }
    this.schedule()
  }

  private async sample(batch: Job[]): Promise<void> {
    const waiting = batch[0]!.waiting
    const controller = new AbortController()
    for (const job of batch) job.batch = controller
    const result = await this.wait(batch.map(job => job.target), waiting ? 30_000 : 0, controller.signal).catch(() => undefined)
    const hasConfirmedSibling = batch.some(j => {
      const s = result?.sessions.find(row => keyOf(row) === keyOf(j.target))?.status
      return s !== undefined && s !== 'unknown' && s !== 'unavailable'
    })
    for (const job of batch) {
      const key = keyOf(job.target)
      if (this.jobs.get(key) !== job) continue
      job.batch = undefined
      const state = result?.sessions.find(row => keyOf(row) === key)?.status
      const previous = job.status
      job.waiting = false
      if (waiting && state === 'unknown' && hasConfirmedSibling) {
        // A sibling returned first. Refresh this target without claiming a disconnection.
        job.due = Date.now() + 1000
        continue
      }
      const wasOffline = job.offline
      job.offline = !state || state === 'unavailable' || state === 'unknown'
      if (job.offline) {
        job.delay = wasOffline && job.delay ? Math.min(60_000, job.delay * 2) : 5000
      } else if (state) {
        job.status = state
        job.confirmed = Date.now()
        job.waiting = state === 'running'
        job.delay = job.waiting ? 1000 : 30_000
      }
      job.due = Date.now() + job.delay
      this.changed(job, previous)
    }
    this.schedule()
  }
}

/** Keep simultaneous requests ordered, leaving foreground notifications to the native client. */
export class AgentAlerts {
  private readonly pending = new Map<string, SessionTarget>()

  add(target: SessionTarget): void { this.pending.set(keyOf(target), target) }
  dismiss(target: SessionTarget): void { this.pending.delete(keyOf(target)) }
  clear(): void { this.pending.clear() }
  first(watch?: AgentWatch): SessionTarget | undefined {
    if (!watch) return this.pending.values().next().value
    for (const [key, target] of this.pending) {
      if (!watch.jobs.get(key)?.offline) return target
    }
    return undefined
  }

  prune(watch: AgentWatch, foreground: string | undefined, enabled: boolean): boolean {
    const before = this.pending.size
    for (const [key, target] of this.pending) {
      const job = watch.jobs.get(key)
      if (!enabled || foreground === target.hostId || !job || job.status !== 'needs_user_input') {
        this.pending.delete(key)
      }
    }
    return before !== this.pending.size
  }
}
