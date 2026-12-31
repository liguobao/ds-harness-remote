import { z } from 'zod'

export const USAGE_QUOTA_CAPABILITY = 'usage.quota.v1' as const

export const USAGE_QUOTA_METHODS = ['usage.quota.read'] as const

export const USAGE_QUOTA_MAX_SOURCES = 16
export const USAGE_QUOTA_MAX_WINDOWS = 8
export const USAGE_QUOTA_MAX_BALANCES = 8

export const USAGE_QUOTA_WARN_REMAINING_PERCENT = 30
export const USAGE_QUOTA_CRIT_REMAINING_PERCENT = 10
export const USAGE_QUOTA_RESET_WARN_MS = 24 * 60 * 60_000
export const USAGE_QUOTA_RESET_CRIT_MS = 6 * 60 * 60_000
export const USAGE_QUOTA_RESET_MIN_WINDOW_MS = 24 * 60 * 60_000
export const USAGE_QUOTA_EXPIRING_MIN_UNUSED_PERCENT = 10
export const USAGE_QUOTA_LOW_BALANCE_THRESHOLD = 10

export const usageQuotaSourceKinds = ['subscription', 'balance'] as const
export type UsageQuotaSourceKind = typeof usageQuotaSourceKinds[number]

export const usageQuotaProviders = ['codex', 'claude', 'deepseek', 'custom'] as const
export type UsageQuotaProvider = typeof usageQuotaProviders[number]

export const usageQuotaSourceStatuses = [
  'ready',
  'unconfigured',
  'auth_error',
  'rate_limited',
  'unavailable',
  'unsupported',
] as const
export type UsageQuotaSourceStatus = typeof usageQuotaSourceStatuses[number]

export const usageQuotaLevels = ['normal', 'warn', 'crit'] as const
export type UsageQuotaLevel = typeof usageQuotaLevels[number]

const nonNegativeSafeIntSchema = z.number().int().min(0).safe()
const currencyCodeSchema = z.string().regex(/^[A-Z]{3,8}$/)
const decimalAmountSchema = z.string().min(1).max(32).regex(/^-?\d+(?:\.\d+)?$/)

export const usageQuotaSourceKindSchema = z.enum(usageQuotaSourceKinds)
export const usageQuotaProviderSchema = z.enum(usageQuotaProviders)
export const usageQuotaSourceStatusSchema = z.enum(usageQuotaSourceStatuses)
export const usageQuotaLevelSchema = z.enum(usageQuotaLevels)

export const usageQuotaWindowSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(64).optional(),
  modelFamily: z.string().min(1).max(64).optional(),
  usedPercent: z.number().finite().min(0).max(100),
  windowMinutes: z.number().int().positive().max(525_600).optional(),
  resetsAt: nonNegativeSafeIntSchema.nullable().optional(),
  limitReached: z.boolean().optional(),
}).strict()

export type UsageQuotaWindow = z.infer<typeof usageQuotaWindowSchema>

export const usageQuotaCreditsSchema = z.object({
  hasCredits: z.boolean(),
  unlimited: z.boolean(),
  balance: decimalAmountSchema.optional(),
  used: z.number().finite().min(0).optional(),
  monthlyLimit: z.number().finite().min(0).optional(),
  currency: currencyCodeSchema.optional(),
}).strict()

export type UsageQuotaCredits = z.infer<typeof usageQuotaCreditsSchema>

export const usageQuotaBalanceWalletSchema = z.object({
  currency: currencyCodeSchema,
  totalBalance: decimalAmountSchema,
  toppedUpBalance: decimalAmountSchema.optional(),
  grantedBalance: decimalAmountSchema.optional(),
}).strict()

export type UsageQuotaBalanceWallet = z.infer<typeof usageQuotaBalanceWalletSchema>

export const usageQuotaSourceSchema = z.object({
  id: z.string().min(1).max(64),
  provider: usageQuotaProviderSchema,
  backend: z.string().min(1).max(32).optional(),
  kind: usageQuotaSourceKindSchema,
  name: z.string().min(1).max(64),
  planLabel: z.string().min(1).max(64).optional(),
  status: usageQuotaSourceStatusSchema,
  windows: z.array(usageQuotaWindowSchema).max(USAGE_QUOTA_MAX_WINDOWS).optional(),
  credits: usageQuotaCreditsSchema.optional(),
  balances: z.array(usageQuotaBalanceWalletSchema).max(USAGE_QUOTA_MAX_BALANCES).optional(),
  fetchedAt: nonNegativeSafeIntSchema.optional(),
  stale: z.boolean().optional(),
}).strict()

export type UsageQuotaSource = z.infer<typeof usageQuotaSourceSchema>

export const usageQuotaReadParamsSchema = z.object({
  forceRefresh: z.boolean().optional(),
  sources: z.array(z.string().min(1).max(64)).min(1).max(USAGE_QUOTA_MAX_SOURCES).optional(),
}).strict()

export type UsageQuotaReadParams = z.infer<typeof usageQuotaReadParamsSchema>

export const usageQuotaSnapshotSchema = z.object({
  fetchedAt: nonNegativeSafeIntSchema,
  sources: z.array(usageQuotaSourceSchema).max(USAGE_QUOTA_MAX_SOURCES),
}).strict()

export type UsageQuotaSnapshot = z.infer<typeof usageQuotaSnapshotSchema>

export function clampQuotaPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

export function quotaRemainingPercent(usedPercent: number): number {
  return clampQuotaPercent(100 - clampQuotaPercent(usedPercent))
}

export function quotaLevelFromRemaining(remainingPercent: number): UsageQuotaLevel {
  if (!Number.isFinite(remainingPercent)) return 'normal'
  if (remainingPercent <= USAGE_QUOTA_CRIT_REMAINING_PERCENT) return 'crit'
  if (remainingPercent <= USAGE_QUOTA_WARN_REMAINING_PERCENT) return 'warn'
  return 'normal'
}

export function quotaLevelFromUsed(usedPercent: number, limitReached?: boolean): UsageQuotaLevel {
  if (limitReached === true) return 'crit'
  return Number.isFinite(usedPercent) ? quotaLevelFromRemaining(quotaRemainingPercent(usedPercent)) : 'normal'
}

export function quotaCycleRemainingPercent(
  window: Pick<UsageQuotaWindow, 'windowMinutes' | 'resetsAt'>,
  nowMs: number,
): number | null {
  if (
    typeof window.windowMinutes !== 'number'
    || !Number.isFinite(window.windowMinutes)
    || window.windowMinutes <= 0
    || typeof window.resetsAt !== 'number'
    || !Number.isFinite(window.resetsAt)
    || window.resetsAt <= 0
  ) {
    return null
  }
  const windowMs = window.windowMinutes * 60_000
  const leftMs = window.resetsAt - nowMs
  if (leftMs <= 0) return 0
  if (leftMs >= windowMs) return 100
  return clampQuotaPercent((leftMs / windowMs) * 100)
}

export function quotaWillLeaveUnused(
  window: Pick<UsageQuotaWindow, 'usedPercent' | 'windowMinutes' | 'resetsAt'>,
  nowMs: number,
): boolean {
  if (
    typeof window.windowMinutes !== 'number'
    || !Number.isFinite(window.windowMinutes)
    || typeof window.resetsAt !== 'number'
    || !Number.isFinite(window.resetsAt)
  ) {
    return false
  }
  const windowMs = window.windowMinutes * 60_000
  const leftMs = window.resetsAt - nowMs
  if (!(windowMs > USAGE_QUOTA_RESET_MIN_WINDOW_MS) || !(leftMs > 0) || leftMs >= windowMs) {
    return false
  }
  const used = clampQuotaPercent(window.usedPercent)
  if (used >= 100) return false
  const elapsedMs = windowMs - leftMs
  if (elapsedMs <= 0) return false
  const projectedUsed = used * (windowMs / elapsedMs)
  return 100 - projectedUsed >= USAGE_QUOTA_EXPIRING_MIN_UNUSED_PERCENT
}

export function quotaResetTimeLevel(leftMs: number, unusedAtReset: boolean): UsageQuotaLevel {
  if (!unusedAtReset || !Number.isFinite(leftMs) || leftMs <= 0) return 'normal'
  if (leftMs <= USAGE_QUOTA_RESET_CRIT_MS) return 'crit'
  if (leftMs <= USAGE_QUOTA_RESET_WARN_MS) return 'warn'
  return 'normal'
}

export interface QuotaPaceSummary {
  /** Positive means burning faster than steady pace; negative means slower. */
  deltaPercent: number
  trend: 'fast' | 'normal' | 'slow'
}

export function computeQuotaPace(
  window: Pick<UsageQuotaWindow, 'usedPercent' | 'windowMinutes' | 'resetsAt'>,
  nowMs: number,
): QuotaPaceSummary | null {
  const cycleRemaining = quotaCycleRemainingPercent(window, nowMs)
  if (cycleRemaining === null) return null
  const cycleElapsed = 100 - cycleRemaining
  if (cycleElapsed < 3 || cycleRemaining <= 0) return null
  const deltaPercent = Math.round(clampQuotaPercent(window.usedPercent) - cycleElapsed)
  const trend: QuotaPaceSummary['trend'] = deltaPercent > 5 ? 'fast' : deltaPercent < -5 ? 'slow' : 'normal'
  return { deltaPercent, trend }
}

/**
 * Exact decimal sum for wallet balances (e.g. recharge + bonus wallets) without
 * IEEE-754 floating-point drift. Ignores non-numeric strings gracefully.
 */
export function sumDecimalBalances(amounts: readonly string[]): string {
  const parsed: Array<{ negative: boolean; whole: string; frac: string }> = []
  let maxScale = 0
  for (const raw of amounts) {
    const trimmed = raw.trim()
    const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(trimmed)
    if (!match) continue
    const frac = match[3] ?? ''
    if (frac.length > maxScale) maxScale = frac.length
    parsed.push({ negative: match[1] === '-', whole: match[2]!, frac })
  }
  if (parsed.length === 0) return '0.00'
  const scale = Math.max(2, maxScale)
  let total = 0n
  for (const item of parsed) {
    const padded = item.whole + item.frac.padEnd(scale, '0')
    const value = BigInt(padded)
    total += item.negative ? -value : value
  }
  const negative = total < 0n
  const abs = negative ? -total : total
  const digits = abs.toString().padStart(scale + 1, '0')
  const whole = digits.slice(0, digits.length - scale)
  const frac = digits.slice(digits.length - scale)
  const trimmedFrac = frac.length > 2 ? frac.replace(/0+$/, '').padEnd(2, '0') : frac
  return `${negative ? '-' : ''}${whole}.${trimmedFrac}`
}
