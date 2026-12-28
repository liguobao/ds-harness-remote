import { MAX_WORKSPACE_UPLOAD_BYTES } from '@ds-harness-remote/protocol'

/**
 * Gateway timing configuration: one normalization path for every entry point.
 *
 * Both the CLI (`main.ts` / `server.ts` parsing env vars) and programmatic
 * construction (`new Gateway(...)`, `createRemoteServer({ ... })`) must funnel
 * through these helpers. A raw `NaN`, `Infinity`, negative or absurdly large
 * value reaching `setTimeout`/`setInterval` is silently coerced by Node into
 * 1ms, which turns a misconfiguration into a connection storm, so every value
 * is range-checked and replaced with a documented fallback.
 */

export interface GatewayTimingOptions {
  helloTimeoutMs?: number
  heartbeatIntervalMs?: number
  heartbeatDisconnectMs?: number
  forceTerminateGraceMs?: number
}

export type NormalizedGatewayOptions = Required<GatewayTimingOptions>

export const HELLO_TIMEOUT_MS_RANGE = { min: 1000, max: 60_000, fallback: 5000 } as const
export const HEARTBEAT_INTERVAL_MS_RANGE = { min: 5000, max: 120_000, fallback: 25_000 } as const
export const FORCE_TERMINATE_GRACE_MS_RANGE = { min: 100, max: 10_000, fallback: 1000 } as const
export const MAX_FRAMES_PER_SEC_RANGE = { min: 64, max: 65_536, fallback: 512 } as const
/** A heartbeat disconnect threshold below two intervals drops healthy peers. */
export const HEARTBEAT_DISCONNECT_MS_MIN_FACTOR = 2
export const HEARTBEAT_DISCONNECT_MS_MAX = 600_000
export const HEARTBEAT_DISCONNECT_MS_FLOOR = 75_000
export const HEARTBEAT_DISCONNECT_MS_FACTOR = 3

type Range = { readonly min: number; readonly max: number; readonly fallback: number }

/**
 * Coerce one timing value. Accepts numbers and numeric strings (env vars), and
 * rejects everything that is not a finite integer inside [min, max].
 */
function normalizeMs(value: unknown, range: Range, label: string): number {
  if (value === undefined || value === null) return range.fallback
  let candidate = Number.NaN
  try {
    if (typeof value === 'number') candidate = value
    else if (typeof value === 'string' && value.trim() !== '') candidate = Number(value)
  } catch {
    candidate = Number.NaN
  }
  if (!Number.isFinite(candidate) || !Number.isInteger(candidate) || candidate < range.min || candidate > range.max) {
    // Never echo the offending input: it can be copy/pasted text that would
    // otherwise be injected into logs verbatim.
    console.warn(`[config] Invalid ${label}. Must be an integer between ${range.min} and ${range.max}. Falling back to ${range.fallback}.`)
    return range.fallback
  }
  return candidate
}

export function parseWebrtcFallbackTimeoutMs(value: number | string | undefined): number | undefined {
  if (value === undefined || (typeof value === 'string' && value.trim() === '')) return undefined
  const timeoutMs = Number(value)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('Invalid DSH_SERVER_WEBRTC_FALLBACK_TIMEOUT_MS: expected an integer between 1 and 2147483647.')
  }
  return timeoutMs
}

/**
 * Optional Server-wide TURN/Relay file-transfer limit. Leaving it unset keeps
 * the plugin's existing tier defaults (20 MiB, or 100 MiB for members).
 * LAN/P2P remains governed by the plugin's 1 GiB cap because that traffic does
 * not pass through the Server.
 */
export function parseMaxUploadBytes(value: number | string | undefined): number | undefined {
  if (value === undefined || (typeof value === 'string' && value.trim() === '')) return undefined
  const bytes = Number(value)
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_WORKSPACE_UPLOAD_BYTES) {
    throw new Error(`Invalid DSH_SERVER_MAX_UPLOAD_BYTES: expected an integer between 1 and ${MAX_WORKSPACE_UPLOAD_BYTES}.`)
  }
  return bytes
}

export function normalizeHelloTimeoutMs(value: unknown): number {
  return normalizeMs(value, HELLO_TIMEOUT_MS_RANGE, 'DSH_SERVER_HELLO_TIMEOUT_MS')
}

export function normalizeHeartbeatIntervalMs(value: unknown): number {
  return normalizeMs(value, HEARTBEAT_INTERVAL_MS_RANGE, 'DSH_SERVER_HEARTBEAT_INTERVAL_MS')
}

/** Fallback scales with the interval so a slower heartbeat still tolerates two missed rounds. */
export function heartbeatDisconnectFallback(heartbeatIntervalMs: number): number {
  return Math.min(
    HEARTBEAT_DISCONNECT_MS_MAX,
    Math.max(HEARTBEAT_DISCONNECT_MS_FLOOR, heartbeatIntervalMs * HEARTBEAT_DISCONNECT_MS_FACTOR),
  )
}

export function normalizeHeartbeatDisconnectMs(value: unknown, heartbeatIntervalMs: number): number {
  const min = heartbeatIntervalMs * HEARTBEAT_DISCONNECT_MS_MIN_FACTOR
  const fallback = heartbeatDisconnectFallback(heartbeatIntervalMs)
  if (value === undefined || value === null) return fallback
  let candidate = Number.NaN
  try {
    if (typeof value === 'number') candidate = value
    else if (typeof value === 'string' && value.trim() !== '') candidate = Number(value)
  } catch {
    candidate = Number.NaN
  }
  if (!Number.isFinite(candidate) || !Number.isInteger(candidate) || candidate < min || candidate > HEARTBEAT_DISCONNECT_MS_MAX) {
    console.warn(
      `[config] Invalid DSH_SERVER_HEARTBEAT_DISCONNECT_MS. Must be an integer between ${min} and ${HEARTBEAT_DISCONNECT_MS_MAX} (at least ${HEARTBEAT_DISCONNECT_MS_MIN_FACTOR}x the heartbeat interval). Falling back to ${fallback}.`,
    )
    return fallback
  }
  return candidate
}

export function normalizeForceTerminateGraceMs(value: unknown): number {
  return normalizeMs(value, FORCE_TERMINATE_GRACE_MS_RANGE, 'DSH_SERVER_FORCE_TERMINATE_GRACE_MS')
}

export function normalizeMaxFramesPerSec(value: unknown): number {
  return normalizeMs(value, MAX_FRAMES_PER_SEC_RANGE, 'DSH_SERVER_MAX_FRAMES_PER_SEC')
}

/**
 * Single normalization point shared by the Gateway constructor and
 * `createRemoteServer`, so no caller can inject an unsafe timer value.
 */
export function normalizeGatewayOptions(options?: GatewayTimingOptions | null): NormalizedGatewayOptions {
  const source: GatewayTimingOptions = options ?? {}
  const heartbeatIntervalMs = normalizeHeartbeatIntervalMs(source.heartbeatIntervalMs)
  return {
    helloTimeoutMs: normalizeHelloTimeoutMs(source.helloTimeoutMs),
    heartbeatIntervalMs,
    heartbeatDisconnectMs: normalizeHeartbeatDisconnectMs(source.heartbeatDisconnectMs, heartbeatIntervalMs),
    forceTerminateGraceMs: normalizeForceTerminateGraceMs(source.forceTerminateGraceMs),
  }
}

const LOCAL_ATTENTION_WEBHOOK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Validate the optional `DSH_SERVER_ATTENTION_WEBHOOK_URL` at startup.
 * Empty/unset disables the webhook. Configured URLs must use `https:`, or
 * explicitly loopback `http://127.0.0.1`, `http://localhost`, or `http://[::1]`,
 * and must never carry embedded username/password credentials. Error messages
 * intentionally omit the offending value so query secrets cannot leak to logs.
 */
export function parseAttentionWebhookUrl(value: unknown): URL | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new Error('Invalid DSH_SERVER_ATTENTION_WEBHOOK_URL: expected a URL string.')
  }
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid DSH_SERVER_ATTENTION_WEBHOOK_URL: malformed URL.')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Invalid DSH_SERVER_ATTENTION_WEBHOOK_URL: embedded credentials are not allowed.')
  }
  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:' && LOCAL_ATTENTION_WEBHOOK_HOSTS.has(parsed.hostname)) return parsed
  throw new Error(
    'Invalid DSH_SERVER_ATTENTION_WEBHOOK_URL: must use https: (or http://127.0.0.1, http://localhost, or http://[::1]).',
  )
}

export interface RefreshPolicy {
  sliding: boolean
  maxLifetimeDays?: number
}

export function parseRefreshPolicy(env: NodeJS.ProcessEnv): RefreshPolicy {
  const flag = env.DSH_SERVER_REFRESH_SLIDING_ENABLED?.trim() || '0'
  if (!['0', '1', 'false', 'true'].includes(flag)) {
    throw new Error('Invalid DSH_SERVER_REFRESH_SLIDING_ENABLED: expected 0, 1, false or true.')
  }
  const sliding = flag === '1' || flag === 'true'
  const days = env.DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS?.trim()
  if (!days) return { sliding }
  if (!sliding || !/^\d+$/.test(days) || Number(days) < 30 || Number(days) > 36500) {
    throw new Error('DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS requires sliding renewal and an integer from 30 to 36500.')
  }
  return { sliding, maxLifetimeDays: Number(days) }
}
