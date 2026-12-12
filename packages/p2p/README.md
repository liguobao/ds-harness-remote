# ds-harness-remote-p2p

Send binary messages directly between two peers over WebRTC.

```sh
npm install ds-harness-remote-p2p
```

## Try it in a browser

Run this module in a browser project that supports npm imports. Both peers run on the same page, without a server.

在同一页面模拟两端，无需服务器。运行后控制台会输出 `hello`。

```js
import { browserRtcFactory, RtcDataChannelTransport } from 'ds-harness-remote-p2p'

const factory = browserRtcFactory()
const a = new RtcDataChannelTransport({
  role: 'initiator', factory,
  onSignal: signal => b.handleSignal(signal),
})
const b = new RtcDataChannelTransport({
  role: 'responder', factory,
  onSignal: signal => a.handleSignal(signal),
})

try {
  const received = new Promise(resolve => b.onMessage(resolve))
  await Promise.all([b.connect(), a.connect()])
  await a.send(new TextEncoder().encode('hello'))
  console.log(new TextDecoder().decode(await received)) // hello
} finally {
  await Promise.all([a.close(), b.close()])
}
```

## Use a self-hosted signaling server · 指定自建 Host

Set `DSH_SERVER_P2P_ENABLED=1` on the [self-hosted server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.md#optional-standalone-p2p-signaling). Set `host` below and run the example on both devices with the same room ID.

1. 在[自建服务端](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)设置 `DSH_SERVER_P2P_ENABLED=1`，确保网页来源与 `DSH_SERVER_PUBLIC_URL` 一致。
2. 把 `host` 换成自己的地址，两台设备运行同一段代码。
3. 在第一台设备复制弹窗里的房间号并确认，60 秒内在第二台设备粘贴并确认。两边都会收到 `hello`。

```js
import { browserRtcFactory, RtcDataChannelTransport } from 'ds-harness-remote-p2p'

const host = 'wss://signal.example.com'
const invite = crypto.getRandomValues(new Uint8Array(32))
const id = btoa(String.fromCharCode(...invite)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const roomId = prompt('Copy this room ID or paste one from your peer', id)
if (!roomId) throw new Error('Room ID required')

const ws = new WebSocket(`${host}/ws/v1/p2p`)
const sendSignal = message => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

let peer
ws.onopen = () => sendSignal({ type: 'join', roomId })
ws.onclose = ({ code }) => {
  if (code !== 1000) console.warn('Signaling closed', code)
}
ws.onmessage = async ({ data }) => {
  const message = JSON.parse(data)
  if (message.type === 'waiting') return
  if (message.type !== 'matched') return peer.handleSignal(message)

  peer = new RtcDataChannelTransport({
    role: message.role,
    iceServers: message.iceServers,
    factory: browserRtcFactory(),
    onSignal: sendSignal,
  })
  peer.onMessage(bytes => {
    if (new TextDecoder().decode(bytes) === 'hello') console.log('hello')
  })
  await peer.connect()
  sendSignal({ type: 'ready' })
  await peer.send(new TextEncoder().encode('hello'))
}
```

The signaling socket closes once both peers are ready. Use `peer.send()` for data and `await peer.close()` when done.

双方就绪后信令会自动断开，数据继续直传。此接口只提供 STUN，无 TURN 或中继兜底。房间号只用于匹配，发送私密数据前请先验证对端身份。
