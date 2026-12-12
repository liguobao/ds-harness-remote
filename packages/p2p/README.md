# ds-harness-remote-p2p

让 Node.js 和浏览器通过 WebRTC 直连，双向收发文本和二进制数据。两端使用同一把共享密钥，SDK 自动完成配对、连接协商和双向认证。

## 安装

```sh
# 浏览器前端项目
npm install ds-harness-remote-p2p

# Node.js 22+，SDK 会自动加载 WebRTC 实现
npm install ds-harness-remote-p2p @roamhq/wrtc
```

## 示例：浏览器和 Node.js 互发消息

先准备一把密钥。可以在一端调用一次 `dsHarnessRemote.generateKey()`，也可以由应用提供 32 字节的安全随机数（`Uint8Array` 或无填充的 Base64URL 字符串）。由接入方通过可信渠道把同一把密钥交给两端。每对设备单独生成，避免写入源码或日志。

### 浏览器

在 HTTPS 或 localhost 页面中运行。示例用输入框接收密钥。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const key = prompt('粘贴共享密钥')?.trim()
if (!key) throw new Error('缺少共享密钥')

const peer = await dsHarnessRemote.connect({ key, onText: console.log })
await peer.send('你好，我是浏览器')
```

### Node.js

把密钥注入环境变量 `P2P_KEY`，将以下代码保存为 `peer.mjs`，用 `ELECTRON_RUN_AS_NODE=1 node peer.mjs` 启动。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const key = process.env.P2P_KEY
if (!key) throw new Error('缺少 P2P_KEY')

const peer = await dsHarnessRemote.connect({ key, onText: console.log })
await peer.send('你好，我是 Node.js')
```

两端启动顺序不限，默认等待 60 秒。连接成功后，双方的控制台都会显示对方的问候。要收发二进制数据，用 `onMessage` 接收原始字节，用 `peer.send(bytes)` 发送 `Uint8Array`。用完调用 `await peer.close()`。

## 信令服务器

### 共享服务器（默认）

省略 `host` 即可使用 `wss://share.r2049.cn/ws/v1/p2p`，无需注册账号或部署服务。

### 自托管服务器

按[自托管部署说明](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)开启 `DSH_SERVER_P2P_ENABLED=1`，让反向代理转发 `/ws/v1/p2p` 的 WebSocket 升级请求。浏览器页面的来源须与 `DSH_SERVER_PUBLIC_URL` 一致。

两端都在 `connect` 中指定同一个 `host`。SDK 自动补全信令路径，连接失败时不会回退到共享服务器。

```js
const peer = await dsHarnessRemote.connect({
  host: 'wss://signal.example.com',
  key,
  onText: console.log,
})
```

两种服务都只负责配对和交换连接信息。服务器能看到配对标识、SDP 和 ICE 候选，收不到原始密钥。认证完成后信令连接关闭，消息在设备之间直接传输。如果网络不允许直连，SDK 不会通过 TURN 或其他中继转发。
