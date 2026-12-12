# ds-harness-remote-p2p

两台设备使用相同的 `host` 和 `sharedKey`，就能通过 WebRTC 直接收发数据。包会自动匹配、协商连接并验证双方持有同一把密钥。

```sh
npm install ds-harness-remote-p2p
```

示例使用 `connectP2P` 和 `generateSharedKey`。如果 npm 上的版本尚未导出这两个接口，可在仓库根目录运行 `npm pack ./packages/p2p`（先安装工作区依赖），在客户端项目中用 `npm install <生成的压缩包路径>` 安装。

## 指定自己的 Host

把两端代码里的 `host` 都换成你的信令服务器地址，例如 `wss://p2p.example.com:8443`。包会自动连接 `/ws/v1/p2p`。

使用[自建 Server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)时，设置 `DSH_SERVER_P2P_ENABLED=1`，确保网页来源与 `DSH_SERVER_PUBLIC_URL` 一致。

## 客户端 A（浏览器）

在 HTTPS 或 localhost 页面中运行。复制弹窗里生成的密钥，通过可信渠道交给 B，然后点确定。

```js
import { connectP2P, generateSharedKey } from 'ds-harness-remote-p2p'

const sharedKey = prompt('复制密钥给 B', generateSharedKey())
if (!sharedKey) throw new Error('缺少共享密钥')

const peer = await connectP2P({
  host: 'wss://signal.example.com',
  sharedKey,
  onMessage(data) {
    if (new TextDecoder().decode(data) === 'hello from B') console.log('hello from B')
  },
})
await peer.send(new TextEncoder().encode('hello from A'))
```

## 客户端 B（Node.js）

使用带内置 WebSocket 和 Web Crypto 的 Node.js 22 或更高版本。Node.js 端另装 `npm install @roamhq/wrtc`，通过 `factory` 提供 WebRTC 实现。浏览器端无需安装这个原生模块。

将下面的代码保存为 `peer.mjs`。通过密钥管理工具把 A 生成的密钥注入环境变量 `P2P_SHARED_KEY`，在 A 确认后的 60 秒内运行 `ELECTRON_RUN_AS_NODE=1 node peer.mjs`。

```js
import { connectP2P } from 'ds-harness-remote-p2p'

if (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE !== '1') {
  throw new Error('请用独立的 Node.js 进程运行')
}
const sharedKey = process.env.P2P_SHARED_KEY
delete process.env.P2P_SHARED_KEY
if (!sharedKey) throw new Error('缺少共享密钥')

const { default: wrtc } = await import('@roamhq/wrtc')
const peer = await connectP2P({
  host: 'wss://signal.example.com',
  sharedKey,
  factory: {
    create: ({ iceServers }) => new wrtc.RTCPeerConnection({ iceServers }),
  },
  onMessage(data) {
    if (new TextDecoder().decode(data) === 'hello from A') console.log('hello from A')
  },
})
process.once('SIGINT', () => { void peer.close() })
await peer.send(Buffer.from('hello from B'))
```

## 如果 B 也使用浏览器

在 60 秒内粘贴 A 发来的密钥并确认。两端都能收到对方的问候。

```js
import { connectP2P } from 'ds-harness-remote-p2p'

const sharedKey = prompt('粘贴 A 发来的密钥')
if (!sharedKey) throw new Error('缺少共享密钥')

const peer = await connectP2P({
  host: 'wss://signal.example.com',
  sharedKey,
  onMessage(data) {
    if (new TextDecoder().decode(data) === 'hello from A') console.log('hello from A')
  },
})
await peer.send(new TextEncoder().encode('hello from B'))
```

已有共享密钥时，直接传入同一份 32 字节随机值（`Uint8Array`）或 `generateSharedKey()` 生成的字符串即可。每对设备单独使用一把密钥，不要写进源码或日志。

连接建立后，信令会自动断开。此接口只使用 STUN，没有 TURN 或中继兜底。用完调用 `await peer.close()`。
