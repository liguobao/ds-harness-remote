import { CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX } from '../control-route.js'

export function controlChannelOrder(preferred: string | undefined): readonly string[] {
  return preferred === CONTROL_FALLBACK_RPC_PREFIX
    ? [CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX]
    : [CONTROL_RPC_PREFIX, CONTROL_FALLBACK_RPC_PREFIX]
}

export function isMissingControlRoute(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false
  const message = reason.message
  const missing = (channel: string): boolean => message.startsWith(`transport failure for ${channel}/`)
    && (message.endsWith(': HTTP 404') || message.endsWith(': HTTP 405'))
  return missing(CONTROL_RPC_PREFIX) || missing(CONTROL_FALLBACK_RPC_PREFIX)
}

export type ControlChannelOutcome<T> =
  | { status: 'ok'; value: T; channel: string }
  | { status: 'missing-route' }
  | { status: 'error'; error: unknown }

export async function callControlChannel<T>(
  call: (channel: string) => Promise<T>,
  channels: readonly string[],
  isMissingRoute: (reason: unknown) => boolean,
): Promise<ControlChannelOutcome<T>> {
  for (const channel of channels) {
    try {
      return { status: 'ok', value: await call(channel), channel }
    } catch (error) {
      if (!isMissingRoute(error)) return { status: 'error', error }
    }
  }
  return { status: 'missing-route' }
}
