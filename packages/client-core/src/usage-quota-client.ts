import {
  quotaLevelFromUsed,
  quotaRemainingPercent,
  usageQuotaReadParamsSchema,
  usageQuotaSnapshotSchema,
  type UsageQuotaLevel,
  type UsageQuotaReadParams,
  type UsageQuotaSnapshot,
  type UsageQuotaSource,
  type UsageQuotaWindow,
} from '@ds-harness-remote/protocol'
import type { RemoteClientCore } from './index.js'

export interface UsageQuotaRpcCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface UsageQuotaRpcTransport {
  call(method: string, params?: unknown, options?: UsageQuotaRpcCallOptions): Promise<unknown>
}

export function createUsageQuotaRpcTransport(
  core: Pick<RemoteClientCore, 'rpc'>,
): UsageQuotaRpcTransport {
  return {
    call: (method, params, options) => core.rpc(
      method,
      params,
      options?.signal,
      options?.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs },
    ),
  }
}

/** Typed encrypted-tunnel client for `usage.quota.v1` RPCs. */
export class RemoteUsageQuotaClient {
  constructor(private readonly transport: UsageQuotaRpcTransport) {}

  async read(
    params: UsageQuotaReadParams = {},
    options?: UsageQuotaRpcCallOptions,
  ): Promise<UsageQuotaSnapshot> {
    const validatedParams = usageQuotaReadParamsSchema.parse(params)
    const raw = await this.transport.call('usage.quota.read', validatedParams, options)
    const parsed = usageQuotaSnapshotSchema.safeParse(raw)
    if (!parsed.success) {
      throw Object.assign(new Error('Invalid usage quota snapshot response.'), { code: 'INVALID_MESSAGE' })
    }
    return parsed.data
  }
}

export function createRemoteUsageQuotaClient(
  transport: UsageQuotaRpcTransport,
): RemoteUsageQuotaClient {
  return new RemoteUsageQuotaClient(transport)
}

export function findQuotaSourceForBackend(
  snapshot: UsageQuotaSnapshot | undefined,
  backend: string | undefined,
): UsageQuotaSource | undefined {
  if (snapshot === undefined || backend === undefined) return undefined
  const normalized = backend.toLowerCase()
  if (normalized === 'codex') {
    return snapshot.sources.find(source => source.provider === 'codex' || source.backend === 'codex')
  }
  if (normalized === 'claude') {
    return snapshot.sources.find(source => source.provider === 'claude' || source.backend === 'claude')
  }
  if (normalized === 'harness') {
    return snapshot.sources.find(source => source.provider === 'deepseek' || source.backend === 'harness')
  }
  return snapshot.sources.find(source => source.backend === normalized || source.id === normalized)
}

function detectModelFamily(modelId: string | undefined): string | undefined {
  if (!modelId) return undefined
  const lower = modelId.toLowerCase()
  for (const family of ['opus', 'sonnet', 'haiku', 'spark']) {
    if (lower.includes(family)) return family
  }
  return undefined
}

/**
 * Pick the most informative window to represent a subscription source (or a
 * specific model row in a model picker). When multiple active windows apply,
 * returns the most constrained window (highest `usedPercent`) so users see the
 * binding limit first.
 */
export function selectPrimaryQuotaWindow(
  source: UsageQuotaSource | undefined,
  modelId?: string,
  nowMs: number = Date.now(),
): UsageQuotaWindow | undefined {
  if (source === undefined || source.status !== 'ready' || !source.windows || source.windows.length === 0) {
    return undefined
  }
  const active = source.windows.filter(win =>
    win.resetsAt == null || win.resetsAt > nowMs,
  )
  const pool = active.length > 0 ? active : source.windows
  const family = detectModelFamily(modelId)
  const scoped = family
    ? pool.filter(win => win.modelFamily?.toLowerCase() === family)
    : []
  const overall = pool.filter(win => win.modelFamily === undefined)
  const candidates = scoped.length > 0 ? [...scoped, ...overall] : overall.length > 0 ? overall : pool

  let best = candidates[0]!
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    if (candidate.usedPercent > best.usedPercent) {
      best = candidate
    } else if (
      candidate.usedPercent === best.usedPercent
      && (candidate.windowMinutes ?? Number.POSITIVE_INFINITY) < (best.windowMinutes ?? Number.POSITIVE_INFINITY)
    ) {
      best = candidate
    }
  }
  return best
}

/**
 * Extract the short (~5h) and weekly (~7d) remaining fractions for dual-window
 * tube indicators when both windows exist on a subscription source.
 */
export function extractShortAndWeeklyWindows(
  source: UsageQuotaSource | undefined,
): { short?: UsageQuotaWindow; weekly?: UsageQuotaWindow } {
  if (!source?.windows?.length) return {}
  const overall = source.windows.filter(win => win.modelFamily === undefined)
  const list = overall.length > 0 ? overall : source.windows
  let short: UsageQuotaWindow | undefined
  let weekly: UsageQuotaWindow | undefined
  for (const win of list) {
    if (win.id === 'five_hour' || (win.windowMinutes !== undefined && win.windowMinutes <= 600)) {
      short ??= win
    } else if (win.id === 'seven_day' || (win.windowMinutes !== undefined && win.windowMinutes >= 7 * 24 * 60)) {
      weekly ??= win
    }
  }
  if (!short && list.length >= 1) short = list[0]
  if (!weekly && list.length >= 2 && list[1] !== short) weekly = list[1]
  return { short, weekly }
}

export interface SubscriptionQuotaSummary {
  remainingPercent: number
  level: UsageQuotaLevel
  bindingWindow: UsageQuotaWindow
  shortWindow?: UsageQuotaWindow
  weeklyWindow?: UsageQuotaWindow
}

export function summarizeSubscriptionSource(
  source: UsageQuotaSource | undefined,
  modelId?: string,
  nowMs: number = Date.now(),
): SubscriptionQuotaSummary | undefined {
  const bindingWindow = selectPrimaryQuotaWindow(source, modelId, nowMs)
  if (bindingWindow === undefined) return undefined
  const remainingPercent = quotaRemainingPercent(bindingWindow.usedPercent)
  const level = quotaLevelFromUsed(bindingWindow.usedPercent, bindingWindow.limitReached)
  const { short, weekly } = extractShortAndWeeklyWindows(source)
  return {
    remainingPercent,
    level,
    bindingWindow,
    shortWindow: short,
    weeklyWindow: weekly,
  }
}
