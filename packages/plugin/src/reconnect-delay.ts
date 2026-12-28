import type { ResolvedConfig } from './config.js'

/** Bounded exponential windows; a nonzero half-window prevents hot retries. */
export function reconnectDelay(config: ResolvedConfig['reconnect'], attempt: number): number {
  const cap = Math.min(config.maxDelayMs, config.initialDelayMs * 2 ** Math.min(attempt, 30))
  return Math.max(1, Math.round(cap * (0.5 + Math.random() * 0.5)))
}
