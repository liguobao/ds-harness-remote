# ds-harness-remote-p2p

通过 WebRTC 在两台设备之间直接收发数据。

```sh
npm install ds-harness-remote-p2p
```

## 指定自己的 Host

把 `host` 换成你的信令服务器地址，例如 `wss://p2p.example.com:8443`。只填协议、域名和可选端口，代码会自动拼上路径。

```js
const host = 'wss://signal.example.com'
const ws = new WebSocket(`${host}/ws/v1/p2p`)
```

使用[自建 Server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)时，开启 `DSH_SERVER_P2P_ENABLED=1`，并确保网页来源与 `DSH_SERVER_PUBLIC_URL` 一致。

`host` 用来创建 WebSocket。`iceServers` 直接使用服务端下发的 STUN 配置。

<details>
<summary>展开完整示例，两台设备互发 hello</summary>

在支持 npm 导入的前端项目中使用下面的代码，用两台设备打开页面。第一端复制弹窗里的房间号并确认，第二端在 60 秒内粘贴同一个房间号并确认。

```js
import { browserRtcFactory, RtcDataChannelTransport } from 'ds-harness-remote-p2p'

const host = 'wss://signal.example.com'
const bytes = crypto.getRandomValues(new Uint8Array(32))
const id = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const roomId = prompt('复制房间号给对方，或粘贴对方的房间号', id)
if (!roomId) throw new Error('请填写房间号')

const ws = new WebSocket(`${host}/ws/v1/p2p`)
const sendSignal = message => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

let peer
ws.onopen = () => sendSignal({ type: 'join', roomId })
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
  peer.onMessage(data => {
    if (new TextDecoder().decode(data) === 'hello') console.log('hello')
  })
  await peer.connect()
  sendSignal({ type: 'ready' })
  await peer.send(new TextEncoder().encode('hello'))
}
```

双方就绪后，信令会自动断开。用 `peer.send()` 继续发送数据，结束时调用 `await peer.close()`。

</details>

信令服务只提供 STUN，没有 TURN 或中继兜底。房间号只用于匹配，发送私密数据前请先验证对端身份。
