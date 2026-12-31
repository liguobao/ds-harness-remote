import {
  USAGE_QUOTA_MAX_BALANCES,
  USAGE_QUOTA_MAX_WINDOWS,
  clampQuotaPercent,
  sumDecimalBalances,
  usageQuotaReadParamsSchema,
  usageQuotaSnapshotSchema,
  type UsageQuotaBalanceWallet,
  type UsageQuotaCredits,
  type UsageQuotaReadParams,
  type UsageQuotaSnapshot,
  type UsageQuotaSource,
  type UsageQuotaSourceStatus,
  type UsageQuotaWindow,
} from '@ds-harness-remote/protocol'
import { canSignalChild, spawnCommandAsync } from './acp/windows-spawn.js'
import type { SafeLogger } from './logging.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'
import { PLUGIN_VERSION } from './version.js'

const DEFAULT_CACHE_TTL_MS = 60_000
const DEFAULT_FORCE_REFRESH_COOLDOWN_MS = 15_000
const CLAUDE_USAGE_TIMEOUT_MS = 15_000
const CLAUDE_USAGE_EXIT_GRACE_MS = 3_000
const CLAUDE_USAGE_MAX_BUFFER_BYTES = 64 * 1024
const CLAUDE_USAGE_REQUEST_ID = 'dsh-remote-usage'
const DEEPSEEK_BALANCE_TIMEOUT_MS = 10_000

const CODEX_PLAN_LABELS: Readonly<Record<string, string>> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
}

const CLAUDE_PLAN_LABELS: Readonly<Record<string, string>> = {
  free: 'Free',
  pro: 'Pro',
  max: 'Max',
  max_5x: 'Max 5x',
  max_20x: 'Max 20x',
  team: 'Team',
  enterprise: 'Enterprise',
}

export interface ClaudeCliPlanUsageRaw {
  rateLimits: unknown
  subscriptionType?: string
}

export interface UsageQuotaHostOptions {
  isCodexEnabled?: () => boolean
  readCodexRateLimits?: () => Promise<unknown>
  isClaudeEnabled?: () => boolean
  readClaudePlanUsage?: (signal: AbortSignal) => Promise<ClaudeCliPlanUsageRaw | null>
  claudeBinary?: string
  localGateway?: LocalTypertGateway
  readDeepSeekBalance?: (signal: AbortSignal) => Promise<unknown>
  harnessVersion?: () => string | undefined
  logger?: SafeLogger
  now?: () => number
  cacheTtlMs?: number
  forceRefreshCooldownMs?: number
}

interface SourceCacheEntry {
  source: UsageQuotaSource
  lastGood?: UsageQuotaSource
  fetchedAt: number
  lastAttemptAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? Math.floor(value * 1000) : Math.floor(value)
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0 && Number.isSafeInteger(Math.floor(parsed))) {
      return Math.floor(parsed)
    }
  }
  return null
}

function toPositiveInt(value: unknown): number | undefined {
  const num = toFiniteNumber(value)
  if (num === null) return undefined
  const rounded = Math.round(num)
  return Number.isSafeInteger(rounded) && rounded > 0 && rounded <= 525_600 ? rounded : undefined
}

function sanitizeDecimalString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toFixed(2)
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return /^-?\d+(?:\.\d+)?$/.test(trimmed) && trimmed.length <= 32 ? trimmed : undefined
}

function sanitizeCurrency(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const upper = value.trim().toUpperCase()
  return /^[A-Z]{3,8}$/.test(upper) ? upper : undefined
}

function sanitizePlanLabel(
  raw: unknown,
  knownMap: Readonly<Record<string, string>>,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('@') || trimmed.length > 48) return undefined
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_')
  if (Object.prototype.hasOwnProperty.call(knownMap, normalized)) {
    return knownMap[normalized]
  }
  if (/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/.test(trimmed)) {
    return trimmed
  }
  return undefined
}

function classifyErrorStatus(error: unknown): UsageQuotaSourceStatus {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  const combined = `${code} ${message}`
  if (/401|token_expired|token_revoked|token_invalidated|unauthorized|auth_required|auth_invalid/i.test(combined)) {
    return 'auth_error'
  }
  if (/429|rate_limit|too_many_requests/i.test(combined)) {
    return 'rate_limited'
  }
  if (/gateway\/invocation-unavailable|method_not_found|unsupported/i.test(combined)) {
    return 'unsupported'
  }
  return 'unavailable'
}

function parseCodexWindow(
  id: string,
  raw: unknown,
  options?: { label?: string; modelFamily?: string; limitReached?: boolean },
): UsageQuotaWindow | null {
  if (!isRecord(raw)) return null
  const used = toFiniteNumber(raw.usedPercent ?? raw.used_percent)
  if (used === null) return null
  const windowMinutes = toPositiveInt(raw.windowMinutes ?? raw.windowDurationMins ?? raw.window_duration_mins)
    ?? (toFiniteNumber(raw.limit_window_seconds) !== null
      ? toPositiveInt(Number(raw.limit_window_seconds) / 60)
      : undefined)
  const resetsAt = toEpochMs(raw.resetsAt ?? raw.reset_at)
  return {
    id,
    ...(options?.label ? { label: options.label } : {}),
    ...(options?.modelFamily ? { modelFamily: options.modelFamily } : {}),
    usedPercent: clampQuotaPercent(used),
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
    ...(options?.limitReached ? { limitReached: true } : {}),
  }
}

function parseCodexCredits(raw: unknown): UsageQuotaCredits | undefined {
  if (!isRecord(raw)) return undefined
  const balance = sanitizeDecimalString(raw.balance)
  const unlimited = raw.unlimited === true
  const hasCredits = typeof raw.hasCredits === 'boolean'
    ? raw.hasCredits
    : typeof raw.has_credits === 'boolean'
      ? raw.has_credits
      : Boolean(balance || unlimited)
  if (!hasCredits && !unlimited && balance === undefined) return undefined
  return {
    hasCredits,
    unlimited,
    ...(balance !== undefined ? { balance } : {}),
    currency: 'USD',
  }
}

export function parseCodexRateLimitsSource(raw: unknown, fetchedAt: number): UsageQuotaSource {
  const base: Omit<UsageQuotaSource, 'status'> = {
    id: 'codex',
    provider: 'codex',
    backend: 'codex',
    kind: 'subscription',
    name: 'Codex',
  }
  if (!isRecord(raw)) {
    return { ...base, status: 'unavailable' }
  }
  const snapshot = isRecord(raw.rateLimits) ? raw.rateLimits : raw
  const limitReached = typeof snapshot.rateLimitReachedType === 'string' && snapshot.rateLimitReachedType.length > 0
  const windows: UsageQuotaWindow[] = []
  const primary = parseCodexWindow('primary', snapshot.primary, { limitReached })
  if (primary) windows.push(primary)
  const secondary = parseCodexWindow('secondary', snapshot.secondary, { limitReached })
  if (secondary) windows.push(secondary)

  // Include secondary model-specific buckets when reported (e.g. specialized models).
  if (isRecord(raw.rateLimitsByLimitId)) {
    const primaryLimitId = typeof snapshot.limitId === 'string' ? snapshot.limitId : 'codex'
    for (const [limitId, bucket] of Object.entries(raw.rateLimitsByLimitId)) {
      if (windows.length >= USAGE_QUOTA_MAX_WINDOWS) break
      if (limitId === primaryLimitId || !isRecord(bucket)) continue
      const safeLabel = typeof bucket.limitName === 'string' && bucket.limitName.trim().length > 0
        ? bucket.limitName.trim().slice(0, 64)
        : limitId.slice(0, 64)
      const safeId = `bucket_${limitId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 50)}`
      const bucketWindow = parseCodexWindow(safeId, bucket.primary ?? bucket.secondary, {
        label: safeLabel,
        modelFamily: limitId.toLowerCase().slice(0, 64),
        limitReached: typeof bucket.rateLimitReachedType === 'string' && bucket.rateLimitReachedType.length > 0,
      })
      if (bucketWindow) windows.push(bucketWindow)
    }
  }

  const credits = parseCodexCredits(snapshot.credits)
  const planLabel = sanitizePlanLabel(snapshot.planType ?? snapshot.plan_type, CODEX_PLAN_LABELS)
  if (windows.length === 0 && credits === undefined && planLabel === undefined) {
    return { ...base, status: 'unconfigured' }
  }
  return {
    ...base,
    ...(planLabel !== undefined ? { planLabel } : {}),
    status: 'ready',
    ...(windows.length > 0 ? { windows } : {}),
    ...(credits !== undefined ? { credits } : {}),
    fetchedAt,
  }
}

function parseClaudeWindowEntry(
  id: string,
  raw: unknown,
  defaults: { windowMinutes?: number; label?: string; modelFamily?: string },
): UsageQuotaWindow | null {
  if (!isRecord(raw)) return null
  const used = toFiniteNumber(raw.utilization ?? raw.percent)
  if (used === null) return null
  const resetsAt = toEpochMs(raw.resets_at ?? raw.resetsAt)
  const severity = typeof raw.severity === 'string' ? raw.severity.toLowerCase() : ''
  const limitReached = /exceed|critical|reject|blocked|limit_reached/.test(severity) || used >= 100
  return {
    id,
    ...(defaults.label ? { label: defaults.label } : {}),
    ...(defaults.modelFamily ? { modelFamily: defaults.modelFamily } : {}),
    usedPercent: clampQuotaPercent(used),
    ...(defaults.windowMinutes !== undefined ? { windowMinutes: defaults.windowMinutes } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
    ...(limitReached ? { limitReached: true } : {}),
  }
}

function detectClaudeFamily(text: string): string | undefined {
  const lower = text.toLowerCase()
  for (const family of ['opus', 'sonnet', 'haiku']) {
    if (lower.includes(family)) return family
  }
  return undefined
}

export function parseClaudePlanUsageSource(
  raw: ClaudeCliPlanUsageRaw | null,
  fetchedAt: number,
): UsageQuotaSource {
  const base: Omit<UsageQuotaSource, 'status'> = {
    id: 'claude',
    provider: 'claude',
    backend: 'claude',
    kind: 'subscription',
    name: 'Claude',
  }
  if (raw === null || !isRecord(raw.rateLimits)) {
    return { ...base, status: 'unconfigured' }
  }
  const body = raw.rateLimits
  const windows: UsageQuotaWindow[] = []
  const seenIds = new Set<string>()
  const pushWindow = (win: UsageQuotaWindow | null) => {
    if (!win || seenIds.has(win.id) || windows.length >= USAGE_QUOTA_MAX_WINDOWS) return
    seenIds.add(win.id)
    windows.push(win)
  }

  // Shape A: structured limits[] array from newer CLI responses.
  if (Array.isArray(body.limits)) {
    for (const item of body.limits) {
      if (!isRecord(item)) continue
      const rawId = typeof item.id === 'string' ? item.id.trim() : ''
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      const lower = `${rawId} ${name}`.toLowerCase()
      if (lower.includes('five_hour') || lower.includes('5h') || lower.includes('5_hour')) {
        pushWindow(parseClaudeWindowEntry('five_hour', item, { windowMinutes: 300 }))
      } else if (lower.includes('seven_day') || lower.includes('7d') || lower.includes('weekly')) {
        const family = detectClaudeFamily(lower)
        const id = family ? `seven_day_${family}` : 'seven_day'
        const label = family ? family[0]!.toUpperCase() + family.slice(1) : undefined
        pushWindow(parseClaudeWindowEntry(id, item, { windowMinutes: 10_080, label, modelFamily: family }))
      } else if (rawId) {
        const family = detectClaudeFamily(lower)
        const safeId = rawId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
        pushWindow(parseClaudeWindowEntry(safeId, item, {
          ...(name ? { label: name.slice(0, 64) } : {}),
          ...(family ? { modelFamily: family } : {}),
        }))
      }
    }
  }

  // Shape B: classic top-level keys (`five_hour`, `seven_day`, `seven_day_sonnet`, etc.).
  pushWindow(parseClaudeWindowEntry('five_hour', body.five_hour, { windowMinutes: 300 }))
  pushWindow(parseClaudeWindowEntry('seven_day', body.seven_day, { windowMinutes: 10_080 }))
  pushWindow(parseClaudeWindowEntry('seven_day_sonnet', body.seven_day_sonnet, {
    windowMinutes: 10_080,
    label: 'Sonnet',
    modelFamily: 'sonnet',
  }))
  pushWindow(parseClaudeWindowEntry('seven_day_opus', body.seven_day_opus, {
    windowMinutes: 10_080,
    label: 'Opus',
    modelFamily: 'opus',
  }))
  pushWindow(parseClaudeWindowEntry('seven_day_haiku', body.seven_day_haiku, {
    windowMinutes: 10_080,
    label: 'Haiku',
    modelFamily: 'haiku',
  }))

  let credits: UsageQuotaCredits | undefined
  if (isRecord(body.extra_usage) && body.extra_usage.is_enabled === true) {
    const used = toFiniteNumber(body.extra_usage.used_credits)
    const monthlyLimit = toFiniteNumber(body.extra_usage.monthly_limit)
    credits = {
      hasCredits: true,
      unlimited: monthlyLimit === null,
      ...(used !== null && used >= 0 ? { used } : {}),
      ...(monthlyLimit !== null && monthlyLimit >= 0 ? { monthlyLimit } : {}),
      currency: 'USD',
    }
  }

  const planLabel = sanitizePlanLabel(
    raw.subscriptionType ?? body.subscription_type ?? body.plan_tier,
    CLAUDE_PLAN_LABELS,
  )
  if (windows.length === 0 && credits === undefined) {
    return { ...base, status: 'unconfigured' }
  }
  return {
    ...base,
    ...(planLabel !== undefined ? { planLabel } : {}),
    status: 'ready',
    ...(windows.length > 0 ? { windows } : {}),
    ...(credits !== undefined ? { credits } : {}),
    fetchedAt,
  }
}

export function parseDeepSeekBalanceSource(raw: unknown, fetchedAt: number): UsageQuotaSource {
  const base: Omit<UsageQuotaSource, 'status'> = {
    id: 'deepseek',
    provider: 'deepseek',
    backend: 'harness',
    kind: 'balance',
    name: 'DeepSeek',
  }
  if (raw === null) {
    return { ...base, status: 'unconfigured' }
  }
  if (!isRecord(raw)) {
    return { ...base, status: 'unavailable' }
  }
  if (raw.status === 'failed') {
    return { ...base, status: 'unavailable' }
  }
  if (raw.status !== 'ready') {
    return { ...base, status: 'unavailable' }
  }

  const byCurrency = new Map<string, { recharge: string[]; bonus: string[] }>()
  const addWallets = (list: unknown, bucket: 'recharge' | 'bonus') => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (!isRecord(item)) continue
      const currency = sanitizeCurrency(item.currency)
      const amount = sanitizeDecimalString(item.balance)
      if (!currency || amount === undefined) continue
      const group = byCurrency.get(currency) ?? { recharge: [], bonus: [] }
      group[bucket].push(amount)
      byCurrency.set(currency, group)
    }
  }
  addWallets(raw.value, 'recharge')
  addWallets(raw.bonusWallets, 'bonus')

  const balances: UsageQuotaBalanceWallet[] = []
  for (const [currency, group] of byCurrency) {
    if (balances.length >= USAGE_QUOTA_MAX_BALANCES) break
    const toppedUpBalance = group.recharge.length > 0 ? sumDecimalBalances(group.recharge) : '0.00'
    const grantedBalance = group.bonus.length > 0 ? sumDecimalBalances(group.bonus) : '0.00'
    const totalBalance = sumDecimalBalances([...group.recharge, ...group.bonus])
    balances.push({
      currency,
      totalBalance,
      toppedUpBalance,
      grantedBalance,
    })
  }
  // Prefer CNY first when both CNY and USD wallets exist.
  balances.sort((a, b) => (a.currency === 'CNY' ? -1 : b.currency === 'CNY' ? 1 : a.currency.localeCompare(b.currency)))

  return {
    ...base,
    status: 'ready',
    balances,
    fetchedAt,
  }
}

export function parseClaudeCliUsageLine(
  line: string,
): { error?: string; usage: ClaudeCliPlanUsageRaw | null } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.type !== 'control_response' || !isRecord(parsed.response)) {
    return null
  }
  const response = parsed.response
  if (response.request_id !== CLAUDE_USAGE_REQUEST_ID) return null
  if (response.subtype !== 'success') {
    const reason = typeof response.error === 'string' && response.error.trim().length > 0
      ? response.error.trim().slice(0, 120)
      : 'unknown error'
    return { error: `claude get_usage failed: ${reason}`, usage: null }
  }
  const body = isRecord(response.response) ? response.response : {}
  if (body.rate_limits_available === false) {
    return { usage: null }
  }
  if (!isRecord(body.rate_limits)) {
    return { error: 'claude get_usage response has no rate_limits', usage: null }
  }
  const subscriptionType = typeof body.subscription_type === 'string' && body.subscription_type.trim().length > 0
    ? body.subscription_type.trim()
    : undefined
  return {
    usage: {
      rateLimits: body.rate_limits,
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    },
  }
}

/**
 * Query Claude Code subscription rate limits through the local `claude` CLI's
 * headless JSON control interface without directly accessing keychain or
 * credential files.
 */
export async function readClaudeCliPlanUsage(
  binary: string,
  signal: AbortSignal,
): Promise<ClaudeCliPlanUsageRaw | null> {
  if (signal.aborted) throw new Error('aborted')
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--setting-sources', 'user',
  ]
  const child = await spawnCommandAsync(binary, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }, { signal })
  child.stderr.resume()

  return await new Promise<ClaudeCliPlanUsageRaw | null>((resolve, reject) => {
    let settled = false
    let buffer = ''
    let exitTimer: ReturnType<typeof setTimeout> | undefined
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(exitTimer)
      clearTimeout(forceKillTimer)
    }

    const terminate = () => {
      try { child.stdin.end() } catch { /* ignore */ }
      if (!canSignalChild(child)) return
      exitTimer = setTimeout(() => {
        if (!canSignalChild(child)) return
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        forceKillTimer = setTimeout(() => {
          if (!canSignalChild(child)) return
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }, 1_000)
        forceKillTimer.unref?.()
      }, CLAUDE_USAGE_EXIT_GRACE_MS)
      exitTimer.unref?.()
    }

    const finish = (error: Error | null, value?: ClaudeCliPlanUsageRaw | null) => {
      if (settled) return
      settled = true
      buffer = ''
      clearTimeout(timeoutTimer)
      signal.removeEventListener('abort', onAbort)
      terminate()
      if (error) reject(error)
      else resolve(value ?? null)
    }

    const onAbort = () => finish(new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      finish(new Error('claude get_usage timed out'))
    }, CLAUDE_USAGE_TIMEOUT_MS)
    timeoutTimer.unref?.()

    child.once('error', error => {
      clearTimers()
      finish(error)
    })
    child.once('close', code => {
      clearTimers()
      finish(new Error(`claude cli exited before get_usage response (${code ?? 'null'})`))
    })
    child.stdin.on('error', () => { /* ignore broken pipe */ })
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      buffer += chunk.toString('utf8')
      if (buffer.length > CLAUDE_USAGE_MAX_BUFFER_BYTES) {
        finish(new Error('claude get_usage output exceeded limit'))
        return
      }
      let newlineIndex: number
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (!line) continue
        const outcome = parseClaudeCliUsageLine(line)
        if (!outcome) continue
        if (outcome.error) finish(new Error(outcome.error))
        else finish(null, outcome.usage)
        return
      }
    })

    const requestLine = JSON.stringify({
      type: 'control_request',
      request_id: CLAUDE_USAGE_REQUEST_ID,
      request: { subtype: 'get_usage' },
    }) + '\n'
    try {
      child.stdin.write(requestLine)
    } catch (error) {
      finish(error instanceof Error ? error : new Error('failed to write claude get_usage request'))
    }
  })
}

async function defaultReadDeepSeekBalance(
  localGateway: LocalTypertGateway,
  version: string,
  signal: AbortSignal,
): Promise<unknown> {
  const peer = localGateway.createPeer?.() ?? localGateway
  const timeout = AbortSignal.timeout(DEEPSEEK_BALANCE_TIMEOUT_MS)
  const combined = AbortSignal.any([signal, timeout])
  try {
    const result = await peer.dispatch('account/getBalance', {
      args: {
        client: {
          version,
          locale: Intl.DateTimeFormat().resolvedOptions().locale || 'en-US',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        },
      },
    }, combined)
    if (!result.ok) {
      throw Object.assign(new Error(result.error.message || 'account/getBalance failed'), {
        code: result.error.code,
      })
    }
    return result.value
  } finally {
    if (peer !== localGateway) {
      await peer.dispose?.().catch(() => undefined)
    }
  }
}

export class UsageQuotaHost {
  private readonly cache = new Map<string, SourceCacheEntry>()
  private readonly inFlight = new Map<string, Promise<UsageQuotaSource>>()
  private readonly lifecycle = new AbortController()
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly forceRefreshCooldownMs: number
  private closed = false

  constructor(private readonly options: UsageQuotaHostOptions = {}) {
    this.now = options.now ?? Date.now
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.forceRefreshCooldownMs = options.forceRefreshCooldownMs ?? DEFAULT_FORCE_REFRESH_COOLDOWN_MS
  }

  invalidate(sourceId?: string): void {
    if (sourceId !== undefined) {
      this.cache.delete(sourceId)
      return
    }
    this.cache.clear()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.lifecycle.abort()
    this.inFlight.clear()
  }

  async read(rawParams: unknown = {}): Promise<UsageQuotaSnapshot> {
    const params: UsageQuotaReadParams = usageQuotaReadParamsSchema.parse(rawParams ?? {})
    const requested = params.sources ? new Set(params.sources) : null
    const forceRefresh = params.forceRefresh === true
    const targetIds = this.activeSourceIds().filter(id => requested === null || requested.has(id))
    const sources = await Promise.all(targetIds.map(id => this.readSource(id, forceRefresh)))
    return usageQuotaSnapshotSchema.parse({
      fetchedAt: this.now(),
      sources,
    })
  }

  private activeSourceIds(): string[] {
    const ids: string[] = []
    if (this.options.readCodexRateLimits !== undefined && (this.options.isCodexEnabled?.() ?? true)) {
      ids.push('codex')
    }
    if (this.options.isClaudeEnabled?.() === true) {
      ids.push('claude')
    }
    if (this.options.readDeepSeekBalance !== undefined || this.options.localGateway?.supportsCarrier === true) {
      ids.push('deepseek')
    }
    return ids
  }

  private async readSource(id: string, forceRefresh: boolean): Promise<UsageQuotaSource> {
    const currentNow = this.now()
    const cached = this.cache.get(id)
    if (cached !== undefined) {
      const withinTtl = currentNow - cached.fetchedAt < this.cacheTtlMs
      const withinForceCooldown = currentNow - cached.lastAttemptAt < this.forceRefreshCooldownMs
      if (!forceRefresh && withinTtl) {
        return cached.source
      }
      if (forceRefresh && withinForceCooldown) {
        return cached.source
      }
    }

    const existing = this.inFlight.get(id)
    if (existing !== undefined) {
      return existing
    }

    const promise = this.fetchSource(id).finally(() => {
      if (this.inFlight.get(id) === promise) {
        this.inFlight.delete(id)
      }
    })
    this.inFlight.set(id, promise)
    return promise
  }

  private async fetchSource(id: string): Promise<UsageQuotaSource> {
    const attemptAt = this.now()
    const previous = this.cache.get(id)
    const fallbackMeta = this.sourceMeta(id)
    try {
      const result = await this.queryUpstream(id)
      if (this.closed) {
        return previous?.lastGood ? { ...previous.lastGood, stale: true } : { ...fallbackMeta, status: 'unavailable' }
      }
      if (result.status === 'ready') {
        this.cache.set(id, {
          source: result,
          lastGood: result,
          fetchedAt: this.now(),
          lastAttemptAt: attemptAt,
        })
        return result
      }
      if (result.status === 'unconfigured' || result.status === 'unsupported') {
        // Explicit unconfigured/unsupported clears any previous good snapshot for this source.
        this.cache.set(id, {
          source: result,
          fetchedAt: this.now(),
          lastAttemptAt: attemptAt,
        })
        return result
      }
      // Transient failure (auth_error / rate_limited / unavailable): never overwrite lastGood,
      // and do not cache the failure as fresh.
      if (previous?.lastGood !== undefined) {
        const staleSource: UsageQuotaSource = { ...previous.lastGood, stale: true }
        this.cache.set(id, {
          source: staleSource,
          lastGood: previous.lastGood,
          fetchedAt: previous.fetchedAt,
          lastAttemptAt: attemptAt,
        })
        return staleSource
      }
      return result
    } catch (error) {
      const status = classifyErrorStatus(error)
      this.options.logger?.debug('usage quota source read failed', { source: id, status })
      if (previous?.lastGood !== undefined && status !== 'unsupported') {
        const staleSource: UsageQuotaSource = { ...previous.lastGood, stale: true }
        this.cache.set(id, {
          source: staleSource,
          lastGood: previous.lastGood,
          fetchedAt: previous.fetchedAt,
          lastAttemptAt: attemptAt,
        })
        return staleSource
      }
      return { ...fallbackMeta, status }
    }
  }

  private async queryUpstream(id: string): Promise<UsageQuotaSource> {
    const fetchedAt = this.now()
    if (id === 'codex') {
      const raw = await this.options.readCodexRateLimits?.()
      return parseCodexRateLimitsSource(raw, fetchedAt)
    }
    if (id === 'claude') {
      const raw = this.options.readClaudePlanUsage !== undefined
        ? await this.options.readClaudePlanUsage(this.lifecycle.signal)
        : await readClaudeCliPlanUsage(this.options.claudeBinary ?? 'claude', this.lifecycle.signal)
      return parseClaudePlanUsageSource(raw, fetchedAt)
    }
    if (id === 'deepseek') {
      const raw = this.options.readDeepSeekBalance !== undefined
        ? await this.options.readDeepSeekBalance(this.lifecycle.signal)
        : this.options.localGateway !== undefined
          ? await defaultReadDeepSeekBalance(
              this.options.localGateway,
              this.options.harnessVersion?.() ?? PLUGIN_VERSION,
              this.lifecycle.signal,
            )
          : null
      return parseDeepSeekBalanceSource(raw, fetchedAt)
    }
    return { ...this.sourceMeta(id), status: 'unsupported' }
  }

  private sourceMeta(id: string): Omit<UsageQuotaSource, 'status'> {
    if (id === 'codex') {
      return { id: 'codex', provider: 'codex', backend: 'codex', kind: 'subscription', name: 'Codex' }
    }
    if (id === 'claude') {
      return { id: 'claude', provider: 'claude', backend: 'claude', kind: 'subscription', name: 'Claude' }
    }
    if (id === 'deepseek') {
      return { id: 'deepseek', provider: 'deepseek', backend: 'harness', kind: 'balance', name: 'DeepSeek' }
    }
    return { id, provider: 'custom', kind: 'subscription', name: id }
  }
}
