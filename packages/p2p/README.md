# ds-harness-remote-p2p

Send binary messages directly between two peers over WebRTC.

```sh
npm install ds-harness-remote-p2p
```

## Try it in a browser

Run this module in a browser project that supports npm imports. Both peers run on the same page, so you can try it without a server.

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

## Connect two devices

Run one peer on each device. Forward each `onSignal` message through a [signaling service](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.md#optional-standalone-p2p-signaling) to the other peer’s `handleSignal`. Pass the STUN configuration as `iceServers` and verify the peer before sending private data.

## 中文用法

在同一浏览器页面运行上面的示例，无需服务器。A 用 `send` 发送消息，B 用 `onMessage` 接收，控制台会输出 `hello`。

跨设备时，两台设备各运行一端。用[信令服务](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)把本端的 `onSignal` 消息转给对端的 `handleSignal`。通过 `iceServers` 传入 STUN 配置，发送私密数据前先验证对端身份。
