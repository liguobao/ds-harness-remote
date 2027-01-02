import type { RemoteMessage } from '@ds-harness-remote/protocol'

export interface EncodedRemoteMessage {
  readonly message: RemoteMessage
  readonly bytes: Uint8Array
}

type EncodedPublishHandler = (event: string, data: unknown, encoded: EncodedRemoteMessage) => Promise<void>

const encodedPublishHandlers = new WeakMap<Function, EncodedPublishHandler>()

// A chunked Hive frame still multiplexes subscriptions. Carry only the data
// channel numbers to the local scheduler, never the frame or extra wire fields.
const hiveTransferChannels = new WeakMap<object, ReadonlySet<number>>()

export function markHiveTransfer(transfer: object, frames: unknown[]): void {
  const channels = new Set<number>()
  for (const frame of frames) {
    if (Array.isArray(frame) && frame[0] === 'data' && Number.isSafeInteger(frame[1])) channels.add(frame[1])
  }
  hiveTransferChannels.set(transfer, channels)
}

export function carriesHiveChannel(transfer: object, channel: number): boolean {
  return hiveTransferChannels.get(transfer)?.has(channel) === true
}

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
