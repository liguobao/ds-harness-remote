# ds-harness-remote-p2p

Create an ordered binary WebRTC DataChannel with your own signaling service.
The ESM package includes TypeScript declarations and has no runtime dependencies.
It handles SDP negotiation, trickle ICE, message fragmentation and path diagnostics.

```sh
npm install ds-harness-remote-p2p
```

## Try a local build

The entire `packages/p2p` directory can be copied into a separate project.
Run these commands in the copy with Node.js and npm installed.

```sh
npm install
npm run check
npm test
npm run build
npm pack
```

Install the resulting tarball in the consuming project with
`npm install /path/to/ds-harness-remote-p2p-<version>.tgz`. The tarball includes
only compiled ESM, declarations, the manifest, README and license.

## Connect two peers

This browser example uses two local peer connections so you can test without
a signaling server. Run it as an ES module with a bundler that resolves npm imports.

```js
import { browserRtcFactory, RtcDataChannelTransport } from 'ds-harness-remote-p2p'

const factory = browserRtcFactory()
const sender = new RtcDataChannelTransport({
  role: 'initiator',
  factory,
  onSignal: signal => receiver.handleSignal(signal),
})
const receiver = new RtcDataChannelTransport({
  role: 'responder',
  factory,
  onSignal: signal => sender.handleSignal(signal),
})

let timer
try {
  const received = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Receive timed out')), 15000)
    receiver.onMessage(resolve)
    receiver.onError(reject)
  })
  const ready = Promise.all([receiver.connect(), sender.connect()])
  const [message] = await Promise.all([
    received,
    ready.then(() => sender.send(new Uint8Array(48 * 1024))),
  ])
  console.log(message.byteLength) // 49152
} finally {
  clearTimeout(timer)
  await Promise.all([sender.close(), receiver.close()])
}
```

## Connect across devices

- Create one transport per peer and connection. Start the responder before
  forwarding the offer. Route each `RtcSignal` from `onSignal` to the matching
  peer's `handleSignal` through your authenticated signaling service. Forward
  offer, answer and ICE messages in order. Early ICE candidates are buffered.
- Supply `iceServers` for STUN or TURN and use `iceTransportPolicy: 'relay'`
  to require TURN. `DirectPreferredRace` can select between two independent
  attempts. The caller starts each attempt and closes the loser.
- Use `browserRtcFactory()` where a global `RTCPeerConnection` is available.
  Other runtimes can supply a custom `RtcPeerConnectionFactory`. The package
  does not install a native WebRTC implementation.
- Register `onMessage` before connecting. The other end can send while local
  path statistics are still being collected. Await `connect(abortSignal)`
  before sending. Always call `close()` on teardown, including after a failure.
- `send(Uint8Array)` queues a message locally. It provides no delivery receipt.
  Bound your send queue and handle failures without blindly replaying data.
  Optional `sendTimeoutMs` detects stalled buffers on implementations that
  reliably drain `bufferedAmount`.
- `getStats()` reports connection state and byte counts. `connectionDetails()`
  can include network addresses. Keep diagnostics, SDP, ICE candidates and
  TURN credentials private. Path classification is an estimate.
- The application owns peer identity, authorization and application-layer
  encryption. WebRTC provides transport encryption. No accounts, signaling
  server, WebSocket relay or automatic reconnection are included.

## Wire compatibility

Both endpoints must use compatible framing. The initiator creates an ordered
channel named `data` by default, configurable via `channelLabel`. Messages
up to 4 MiB are supported. The codec splits large messages into 8 KiB payloads
with a 12-byte RTCH header. Short messages pass through unchanged unless they
begin with `RTCH`, in which case the default codec adds a single-fragment
header. Use `framing: 'legacy'` only with peers that reserve that prefix and
reject single-fragment headers. A raw DataChannel peer must implement the same
format or use `RtcChunkCodec` to encode and decode messages.
