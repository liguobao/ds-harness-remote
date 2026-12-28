import type { ResolvedConfig } from './config.js'

export interface IdleUpgradeGuard {
  // Schedule reads are asynchronous. Always sample the live registries and
  // local permission synchronously after the last await, right before dispatch.
  scheduleEmpty(): Promise<boolean>
  inactive(): boolean
}

export function harnessOnly(config: ResolvedConfig): boolean {
  return config.enabled && !config.codex.enabled && !config.cursor.enabled
    && config.hive?.enabled === false && config.acp !== undefined
    && (!config.acp.enabled || config.acp.backends.every(backend => backend.enabled === false))
}

interface Registry {
  list(options?: { limit: number }): unknown
}

function isActivityRegistry(value: unknown): value is Registry {
  return typeof value === 'object' && value !== null && 'list' in value && typeof value.list === 'function'
}

// Cordis wraps service reads in fresh context-bound proxies.
function activityServiceIdentity(service: object): unknown {
  return Reflect.get(service, Symbol.for('cordis.original')) ?? service
}

function isEmptyRoster(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0
}

/** Use only public Cordis services. No session activation or history scan. */
export function harnessIdleGuard(
  get: (name: string) => unknown,
  localIdle: () => boolean,
): IdleUpgradeGuard | undefined {
  const schedule = get('schedule')
  if (!isActivityRegistry(schedule) || !['sessions', 'agents', 'jobs'].every(name => isActivityRegistry(get(name)))) return undefined
  return {
    inactive() {
      const current = get('schedule')
      if (!localIdle() || !isActivityRegistry(current) || activityServiceIdentity(current) !== activityServiceIdentity(schedule)) return false
      // jobs.list() without a caller covers *unowned* jobs. Owned jobs,
      // Agent PTYs and sidebar terminals are tied to live Agent owners. Reject
      // every live Session and Agent, including idle ones and subagents.
      return ['sessions', 'agents', 'jobs'].every(name => {
        const service = get(name)
        return isActivityRegistry(service) && isEmptyRoster(service.list())
      })
    },
    async scheduleEmpty() {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const page: unknown = await Promise.race([
          schedule.list({ limit: 1 }),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), 5_000)
            timer.unref?.()
          }),
        ])
        return typeof page === 'object' && page !== null && 'items' in page && isEmptyRoster(page.items)
          && 'total' in page && page.total === 0 && 'shown' in page && page.shown === 0
          && 'offset' in page && page.offset === 0
      } catch {
        return false
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
