import type { RemoteMessage } from '@ds-harness-remote/protocol'

export interface EncodedRemoteMessage {
  readonly message: RemoteMessage
  readonly bytes: Uint8Array
}

type EncodedPublishHandler = (event: string, data: unknown, encoded: EncodedRemoteMessage) => Promise<void>

const encodedPublishHandlers = new WeakMap<Function, EncodedPublishHandler>()

/**
 * Attach a pre-encoded publish fast path to a bridge publish callback without
 * adding extra arguments to plain two-argument callbacks or test spies.
 */
export function attachEncodedPublish<TEvent extends string, TData>(
  publish: (event: TEvent, data: TData) => Promise<void>,
  publishEncoded: (event: TEvent, data: TData, encoded: EncodedRemoteMessage) => Promise<void>,
): (event: TEvent, data: TData) => Promise<void> {
  encodedPublishHandlers.set(publish, publishEncoded as EncodedPublishHandler)
  return publish
}

export function publishWithEncoded<TEvent extends string, TData>(
  publish: (event: TEvent, data: TData) => Promise<void>,
  event: TEvent,
  data: TData,
  encoded: EncodedRemoteMessage,
): Promise<void> {
  const fast = encodedPublishHandlers.get(publish)
  return fast !== undefined ? fast(event, data, encoded) : publish(event, data)
}
