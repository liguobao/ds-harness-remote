# ds-harness-remote-p2p

通过 WebRTC 在两台设备之间直接收发数据。

```sh
npm install ds-harness-remote-p2p
```

## 指定自己的 Host

把两端的 `host` 都改成自己的信令服务器地址，例如 `const host = 'wss://p2p.example.com:8443'`。代码会自动拼上 `/ws/v1/p2p`，不用手动加路径。

使用[自建 Server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)时，设置 `DSH_SERVER_P2P_ENABLED=1`，确保网页来源与 `DSH_SERVER_PUBLIC_URL` 一致。`iceServers` 使用服务端下发的 STUN 配置。

## 两台设备互发消息

在支持 npm 导入的浏览器项目中，先运行 A，再运行 B。

<details>
<summary>客户端 A · 创建房间</summary>

复制弹窗中的房间号，点击确定。控制台显示「等待 B 加入」后，把房间号发给 B。

```js
import { browserRtcFactory, RtcDataChannelTransport } from 'ds-harness-remote-p2p'

const host = 'wss://signal.example.com'
const bytes = crypto.getRandomValues(new Uint8Array(32))
const id = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const roomId = prompt('复制房间号给 B，然后点击确定', id)
if (!roomId) throw new Error('请填写房间号')

const ws = new WebSocket(`${host}/ws/v1/p2p`)
const sendSignal = message => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

let peer
ws.onopen = () => sendSignal({ type: 'join', roomId })
ws.onmessage = async ({ data }) => {
  const message = JSON.parse(data)
  if (message.type === 'waiting') return console.log('等待 B 加入')
  if (message.type !== 'matched') return peer.handleSignal(message)

  peer = new RtcDataChannelTransport({
    role: message.role,
    iceServers: message.iceServers,
    factory: browserRtcFactory(),
    onSignal: sendSignal,
  })
  peer.onMessage(data => {
    if (new TextDecoder().decode(data) === 'hello from B') console.log('hello from B')
  })
  await peer.connect()
  sendSignal({ type: 'ready' })
  await peer.send(new TextEncoder().encode('hello from A'))
}
```

</details>

<details>
<summary>客户端 B · 加入房间</summary>

在 A 创建房间后的 60 秒内，粘贴 A 发来的房间号并确认。

```js
import { browserRtcFactory, RtcDataChannelTransport } from 'ds-harness-remote-p2p'

const host = 'wss://signal.example.com'
const roomId = prompt('粘贴 A 发来的房间号')
if (!roomId) throw new Error('请填写房间号')

const ws = new WebSocket(`${host}/ws/v1/p2p`)
const sendSignal = message => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

let peer
ws.onopen = () => sendSignal({ type: 'join', roomId })
ws.onmessage = async ({ data }) => {
  const message = JSON.parse(data)
  if (message.type === 'waiting') {
    ws.close()
    throw new Error('请确认 A 已创建房间，且房间号一致')
  }
  if (message.type !== 'matched') return peer.handleSignal(message)

  peer = new RtcDataChannelTransport({
    role: message.role,
    iceServers: message.iceServers,
    factory: browserRtcFactory(),
    onSignal: sendSignal,
  })
  peer.onMessage(data => {
    if (new TextDecoder().decode(data) === 'hello from A') console.log('hello from A')
  })
  await peer.connect()
  sendSignal({ type: 'ready' })
  await peer.send(new TextEncoder().encode('hello from B'))
}
```

</details>

连接成功后，A 收到 `hello from B`，B 收到 `hello from A`。信令会自动断开，双方可以继续用 `peer.send()` 发消息，结束时调用 `await peer.close()`。

此信令服务只提供 STUN，没有 TURN 或中继兜底。房间号只用于匹配，发送私密数据前请先验证对端身份。
