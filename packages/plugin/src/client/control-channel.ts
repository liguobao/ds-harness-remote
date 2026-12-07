import type { ControlResult } from './types.js'
import { CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX } from '../control-route.js'

/** Try the channel that last worked first, then the other one. */
export function controlChannelOrder(preferred?: string): readonly string[] {
  return preferred === CONTROL_FALLBACK_RPC_PREFIX
    ? [CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX]
    : [CONTROL_RPC_PREFIX, CONTROL_FALLBACK_RPC_PREFIX]
}

/**
 * Only a confirmed missing route may move a request to the other prefix.
 *
 * A timeout, disconnect or HTTP 5xx can arrive after the Host already executed
 * a write, so treating it as a missing route would replay that write on the
 * alternate prefix.
 */
export function isMissingControlRoute(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false
  const message = reason.message
  const missing = (channel: string): boolean => message.startsWith(`transport failure for ${channel}/`)
    && (message.endsWith(': HTTP 404') || message.endsWith(': HTTP 405'))
  return missing(CONTROL_RPC_PREFIX) || missing(CONTROL_FALLBACK_RPC_PREFIX)
}

export interface ControlChannelOutcome {
  readonly channel: string
  readonly result: ControlResult<unknown>
}

/**
 * Send one control request, trying the alternate prefix only when the current
 * one reports the route missing. Returns `undefined` when both prefixes report
 * a missing route.
 */
export async function callControlRoute(
  call: (channel: string, endpoint: string, payload: unknown) => Promise<ControlResult<unknown>>,
  endpoint: string,
  payload: unknown,
  preferred?: string,
): Promise<ControlChannelOutcome | undefined> {
  for (const channel of controlChannelOrder(preferred)) {
    try {
      return { channel, result: await call(channel, endpoint, payload) }
    } catch (reason) {
      if (!isMissingControlRoute(reason)) throw reason
    }
  }
  return undefined
}
