import type { RtcIceServer } from '@ds-harness-remote/webrtc'
import type { SafeLogger } from './logging.js'

/**
 * Why a WebRTC attempt ended up without any STUN server.
 *
 * - `fetch-failed`: the Server ICE/TURN credentials request threw.
 * - `empty`: the Server returned no ICE servers at all.
 * - `no-stun`: servers were returned (or survived filtering) but none of
 *   their URLs is a STUN URL, e.g. a TURN-only list, or a TURN-only list
 *   emptied by `stunOnlyIceServers` on a direct attempt.
 */
export type NoStunIceServersReason = 'fetch-failed' | 'empty' | 'no-stun'

export function hasStunIceServer(iceServers: readonly RtcIceServer[]): boolean {
  return iceServers.some(server => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
    return urls.some(url => {
      const value = url.trim().toLowerCase()
      return value.startsWith('stun:') || value.startsWith('stuns:')
    })
  })
}

export function hasTurnIceServer(iceServers: readonly RtcIceServer[]): boolean {
  return iceServers.some(server => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
    return urls.some(url => {
      const value = url.trim().toLowerCase()
      return value.startsWith('turn:') || value.startsWith('turns:')
    })
  })
}

/**
 * Warn explicitly when an attempt will gather without STUN.
 *
 * An empty or TURN-only `iceServers` list must mean "no STUN, host
 * candidates only" (plus TURN relay candidates when present); it must never
 * silently fall back to a hardcoded public STUN server. werift's built-in
 * default STUN server is removed by patches/werift@0.26.0.patch (#965);
 * this warning makes the resulting host-only gathering visible in
 * Host/Client logs instead of silent.
 *
 * Returns true when a warning was emitted.
 */
export function warnIfNoStunIceServer(
  logger: SafeLogger | undefined,
  iceServers: readonly RtcIceServer[],
  fields: { connectionId?: string, attempt?: string, reason?: NoStunIceServersReason } = {},
): boolean {
  if (fields.reason !== 'fetch-failed' && hasStunIceServer(iceServers)) return false
  const reason: NoStunIceServersReason = fields.reason
    ?? (iceServers.length === 0 ? 'empty' : 'no-stun')
  logger?.warn('no STUN server configured for WebRTC; gathering host candidates only', {
    ...(fields.connectionId === undefined ? {} : { connectionId: fields.connectionId }),
    ...(fields.attempt === undefined ? {} : { attempt: fields.attempt }),
    reason,
    iceServerCount: iceServers.length,
  })
  return true
}
