/** Bound Relay buffering without changing the encrypted frame order. Call from serialized data sends. */
export async function waitForRelayCapacity(socket: { readonly readyState: number; readonly bufferedAmount?: number }): Promise<void> {
  const started = Date.now()
  while ((socket.bufferedAmount ?? 0) > 512 * 1024) {
    if (socket.readyState !== 1 || Date.now() - started > 10_000) throw new Error('Relay consumer is too slow or disconnected')
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  if (socket.readyState !== 1) throw new Error('Relay transport closed')
}

/** Pace negotiated large messages on Relay while retaining the existing socket backpressure. */
export async function* paceRelayFragments(
  frames: readonly Uint8Array[],
  isRelay: () => boolean,
): AsyncGenerator<Uint8Array> {
  const bytesPerMs = (1024 * 1024) / 1000
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index]!
    const started = performance.now()
    yield frame
    if (index + 1 < frames.length && isRelay()) {
      const delay = frame.byteLength / bytesPerMs - (performance.now() - started)
      if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, Math.ceil(delay)))
    }
  }
}
