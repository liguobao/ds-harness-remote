import {
  USAGE_QUOTA_LOW_BALANCE_THRESHOLD,
  type UsageQuotaBalanceWallet,
  type UsageQuotaSourceStatus,
  type UsageQuotaWindow,
} from '@ds-harness-remote/protocol'
import { cacheHitRate, resolveSessionUsage } from '../../lib/session-usage'
import { strings } from '../../locales/i18n'
import type { ChatItem, RemoteSession } from '../../types'

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  CNY: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
}

export function formatCurrencyBalance(currency: string, amount: string): string {
  const code = currency.trim().toUpperCase()
  const symbol = CURRENCY_SYMBOLS[code]
  const parsed = Number(amount)
  const formatted = Number.isFinite(parsed)
    ? parsed.toFixed(2)
    : amount.trim()
  if (symbol !== undefined) {
    return `${symbol}${formatted}`
  }
  return `${code} ${formatted}`
}

export function isLowBalanceWallet(wallet: UsageQuotaBalanceWallet): boolean {
  const value = Number(wallet.totalBalance)
  return Number.isFinite(value) && value < USAGE_QUOTA_LOW_BALANCE_THRESHOLD
}

export function formatResetDuration(
  resetsAtMs: number | null | undefined,
  nowMs: number,
  compact: boolean,
): string | null {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0) {
    return null
  }
  const leftMs = resetsAtMs - nowMs
  if (leftMs <= 0) return strings.usageQuota.awaitingRefresh
  const totalMinutes = Math.max(1, Math.floor(leftMs / 60_000))
  const d = Math.floor(totalMinutes / 1440)
  const h = Math.floor((totalMinutes % 1440) / 60)
  const m = totalMinutes % 60
  if (compact) {
    if (d > 0) return strings.usageQuota.compactDays(d)
    if (h > 0) return strings.usageQuota.compactHours(h)
    return strings.usageQuota.compactMinutes(m)
  }
  if (d > 0) {
    return h > 0 ? strings.usageQuota.durationDaysHours(d, h) : strings.usageQuota.durationDays(d)
  }
  if (h > 0) {
    return m > 0 ? strings.usageQuota.durationHoursMinutes(h, m) : strings.usageQuota.durationHours(h)
  }
  return strings.usageQuota.durationMinutes(m)
}

export function formatResetCountdownLine(
  resetsAtMs: number | null | undefined,
  nowMs: number,
): string | null {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0) {
    return null
  }
  if (resetsAtMs <= nowMs) return strings.usageQuota.awaitingRefresh
  const duration = formatResetDuration(resetsAtMs, nowMs, false)
  if (!duration) return null
  return strings.usageQuota.resetsIn(duration)
}

export function formatResetAbsoluteTime(
  resetsAtMs: number | null | undefined,
  nowMs: number,
  locale: string,
): string | null {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0) {
    return null
  }
  const date = new Date(resetsAtMs)
  if (!Number.isFinite(date.getTime())) return null
  const now = new Date(nowMs)
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  try {
    const timeText = new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
    if (sameDay) return timeText
    const dateText = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(date)
    return `${dateText} ${timeText}`
  } catch {
    return date.toTimeString().slice(0, 5)
  }
}

export function formatWindowTitle(window: UsageQuotaWindow): string {
  const base = window.id === 'five_hour' || (window.windowMinutes !== undefined && window.windowMinutes <= 600)
    ? strings.usageQuota.windowFiveHour
    : window.id === 'seven_day' || (window.windowMinutes !== undefined && window.windowMinutes >= 7 * 24 * 60)
      ? strings.usageQuota.windowSevenDay
      : strings.usageQuota.windowGeneric
  if (window.label && window.label.trim().length > 0) {
    return strings.usageQuota.windowScopedTitle(window.label.trim(), base)
  }
  return base
}

export function formatQuotaStatusText(status: UsageQuotaSourceStatus): string {
  switch (status) {
    case 'unconfigured': return strings.usageQuota.statusUnconfigured
    case 'auth_error': return strings.usageQuota.statusAuthError
    case 'rate_limited': return strings.usageQuota.statusRateLimited
    case 'unsupported': return strings.usageQuota.statusUnsupported
    case 'unavailable':
    default:
      return strings.usageQuota.statusUnavailable
  }
}

export function formatUpdatedClock(fetchedAtMs: number | undefined, locale: string): string | null {
  if (typeof fetchedAtMs !== 'number' || !Number.isFinite(fetchedAtMs) || fetchedAtMs <= 0) {
    return null
  }
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(fetchedAtMs))
  } catch {
    return new Date(fetchedAtMs).toTimeString().slice(0, 5)
  }
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return Math.round(tokens).toLocaleString()
}

export interface BackendTokenShare {
  backend: string
  label: string
  tokens: number
  ratio: number
}

export interface SessionTokenOverview {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheHitPercent?: number
  sessionCount: number
  byBackend: BackendTokenShare[]
}

function backendTitle(backend: string): string {
  if (backend === 'harness') return 'DeepSeek'
  if (backend === 'codex') return 'Codex'
  if (backend === 'claude') return 'Claude'
  return backend[0] ? backend[0].toUpperCase() + backend.slice(1) : backend
}

export function aggregateSessionTokens(
  sessions: readonly RemoteSession[],
  messages: Record<string, ChatItem[]>,
): SessionTokenOverview {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let hasCacheInfo = false
  let sessionCount = 0
  const totalsByBackend = new Map<string, number>()

  for (const session of sessions) {
    const summary = resolveSessionUsage(session, messages[session.sessionId] ?? [])
    if (summary === undefined) continue
    const total = summary.inputTokens + summary.outputTokens
    if (total <= 0) continue
    sessionCount += 1
    inputTokens += summary.inputTokens
    outputTokens += summary.outputTokens
    if (summary.cacheReadTokens !== undefined) {
      hasCacheInfo = true
      cacheReadTokens += summary.cacheReadTokens
    }
    const backend = session.backend ?? 'harness'
    totalsByBackend.set(backend, (totalsByBackend.get(backend) ?? 0) + total)
  }

  const totalTokens = inputTokens + outputTokens
  const cacheHitPercent = hasCacheInfo && inputTokens > 0
    ? Math.round((cacheHitRate({ inputTokens, outputTokens, cacheReadTokens }) ?? 0) * 100)
    : undefined

  const byBackend: BackendTokenShare[] = [...totalsByBackend.entries()]
    .filter(([, tokens]) => tokens > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([backend, tokens]) => ({
      backend,
      label: backendTitle(backend),
      tokens,
      ratio: totalTokens > 0 ? tokens / totalTokens : 0,
    }))

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheHitPercent,
    sessionCount,
    byBackend,
  }
}
