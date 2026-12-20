# ds-harness-remote-p2p

基于 WebRTC 的多端 P2P 通信 SDK，支持浏览器和 Node.js 之间有序收发文本和二进制消息。

**两端使用同一把 `pairKey`，各调用一次 `dsHarnessRemote.connect()`。** SDK 负责配对、双向认证和消息分片，默认使用共享信令服务，无需注册账号或部署服务器。

[快速开始](#快速开始) · [配对密钥](#配对密钥) · [共享与自托管服务](#共享与自托管服务) · [API](#api) · [排错](#排错)

## 快速开始

让浏览器和 Node.js 互发一条消息。暂时只有一台设备时，可以先运行[单机自测](#单机自测)。

### 生成 pairKey

在已安装 SDK 的一端生成配对密钥。每对设备只需生成一次。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const pairKey = dsHarnessRemote.generatePairKey()
```

通过应用已有的可信渠道把同一个 `pairKey` 提供给两端。下面的 Node.js 示例从环境变量 `P2P_KEY` 读取它，浏览器示例通过函数参数接收它。

应用也可以[自行生成密钥](#配对密钥)或使用已有的密钥管理服务。

### Node.js 端

```sh
npm install ds-harness-remote-p2p @roamhq/wrtc
```

使用 Node.js 22+。将密钥的 Base64URL 字符串注入环境变量 `P2P_KEY`，把以下代码保存为 `node-peer.mjs`。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const pairKey = process.env.P2P_KEY
if (!pairKey) throw new Error('缺少 P2P_KEY')

const peer = await dsHarnessRemote.connect({
  pairKey,
  timeoutMs: 0,
  onText: console.log,
})

await peer.send('Hello from Node.js')
```

```sh
ELECTRON_RUN_AS_NODE=1 node node-peer.mjs
```

`timeoutMs: 0` 让这个进程持续等待另一端上线。此时终端暂时没有输出。

### 浏览器端

```sh
npm install ds-harness-remote-p2p
```

在前端项目中导出这个函数。页面通过 HTTPS 或 localhost 加载，应用取得密钥后调用 `connectDevice(pairKey)`。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

export async function connectDevice(pairKey) {
  const peer = await dsHarnessRemote.connect({
    pairKey,
    onText: console.log,
  })
  await peer.send('Hello from browser')
  return peer
}
```

连接成功后，两个窗口会分别显示对方发来的消息。

| 在哪里看 | 收到的消息 |
| --- | --- |
| Node.js 终端 | `Hello from browser` |
| 浏览器控制台 | `Hello from Node.js` |

继续调用 `await peer.send('下一条消息')` 即可复用连接。通信结束时调用 `await peer.close()`。

## 配对密钥

同一设备可以同时连接多个对端。例如，一台电脑同时连接手机和平板时，电脑与手机共用一把密钥，电脑与平板共用另一把。电脑调用两次 `connect()`，得到两个独立的 `Peer`。

应用负责设备授权和密钥分发。每对设备只生成一把密钥，SDK 验证双方持有同一把密钥。

| 来源 | 生成方式 |
| --- | --- |
| SDK | `dsHarnessRemote.generatePairKey()` |
| Web Crypto | `crypto.getRandomValues(new Uint8Array(32))` |
| 已有密钥管理服务 | 为这对设备提供 32 字节的安全随机密钥 |

`connect()` 接受 32 字节的 `Uint8Array` 或同一密钥的无填充 Base64URL 字符串（43 个字符）。SDK 生成方法直接返回字符串。请勿把密钥放进源码、URL 或日志。

## Node.js 局域网直连

两台 Node.js 设备按上面的方式安装并启动，在同一局域网内使用相同的密钥，各调用一次：

```js
const peer = await dsHarnessRemote.connect({
  mode: 'lan',
  pairKey: process.env.P2P_KEY,
  onText: console.log,
})
await peer.send('Hello from LAN')
```

此模式使用默认组播网卡，要求双方有可互访的 RFC1918 私网 IPv4 地址，并允许 UDP 组播（239.255.42.99:45872，TTL 1）和 WebRTC 直连。访客网络隔离、VPN 或组播过滤可能导致超时。浏览器不支持此模式。不能同时指定 `host`。

双方从密钥派生 AES-256-GCM 密钥，加密发现消息、SDP 和 ICE 候选。每次连接使用新的随机标识，互相确认后再启动 WebRTC，并沿用数据通道双向认证。局域网内仍可观察到组播流量和源地址。配对结束后关闭组播套接字。无需信令服务器、STUN 或 TURN，超时不会回退到共享服务。断开后双方重新调用 `connect()`。

## 共享与自托管服务

两端使用相同的信令服务。信令服务器负责匹配设备、交换连接信息，能看到配对标识、SDP 和 ICE 候选，收不到原始密钥。认证完成后信令连接关闭，消息在设备间直接传输。

### 共享服务

默认使用 `wss://share.r2049.cn/ws/v1/p2p`。

```js
const peer = await dsHarnessRemote.connect({ pairKey })
```

### 自托管服务

两端指定相同的 `host`。SDK 自动补全 `/ws/v1/p2p`，只连接指定的服务。

```js
const peer = await dsHarnessRemote.connect({
  pairKey,
  host: 'wss://signal.example.com',
})
```

[自托管部署指南](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令) 中的独立信令服务默认关闭。设置 `DSH_SERVER_P2P_ENABLED=1`，让反向代理转发上述路径的 WebSocket 升级请求。浏览器的 Origin 须与 `DSH_SERVER_PUBLIC_URL` 匹配。跨网络连接时配置 `DSH_SERVER_STUN_URLS`，留空时只有本机候选地址。

两种服务都只支持直连。若网络阻止 WebRTC 直连，SDK 不会通过 TURN 或其他中继转发消息。

## 单机自测

还没有接入密钥分发流程时，可以用一个 Node.js 进程模拟两台设备。安装 Node.js 端的依赖，保存为 `hello.mjs`，用 `ELECTRON_RUN_AS_NODE=1 node hello.mjs` 运行。示例会连接共享信令服务，收到 `hello` 后退出。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const pairKey = dsHarnessRemote.generatePairKey()
const [a, b] = await Promise.all([
  dsHarnessRemote.connect({ pairKey }),
  dsHarnessRemote.connect({ pairKey }),
])

try {
  const received = new Promise(resolve => b.onText(resolve))
  await a.send('hello')
  console.log(await received) // hello
} finally {
  await Promise.all([a.close(), b.close()])
}
```

## API

默认导出 `dsHarnessRemote`，也可按需导入 `connect`、`generatePairKey` 和 TypeScript 类型 `ConnectOptions`、`Peer`。

### `generatePairKey(): string`

可选。生成 32 字节随机密钥，返回无填充的 Base64URL 字符串。应用已有符合要求的密钥时，直接传给 `connect()`。

### `connect(options): Promise<Peer>`

完成配对、WebRTC 协商和双向认证后返回 `Peer`。仅 `pairKey` 必填。

| 参数 | 用途 |
| --- | --- |
| `pairKey` | `string` 或 `Uint8Array`，两端共用的 32 字节随机密钥。明显弱密钥会在联网前被拒绝 |
| `onText` | `(text: string) => void`，按 UTF-8 解码每条消息 |
| `onMessage` | `(bytes: Uint8Array) => void`，保留每条消息的原始字节 |
| `timeoutMs` | 默认 `60000` 毫秒。设为 `0` 持续等待对端上线 |
| `signal` | `AbortSignal`，取消等待或协商。连接成功后使用 `peer.close()` |
| `mode` | 默认 `server`，Node.js 双端可选 `lan` |
| `host` | 信令服务地址，支持 WSS 或 HTTPS。路径留空或使用 `/ws/v1/p2p`，不带查询参数。仅回环地址允许明文 WS |
| `factory` | 自定义 `RtcPeerConnectionFactory`，覆盖默认 WebRTC 实现 |

**接收第一条消息。** 对端可能在本地 `await connect()` 返回前发来消息。将接收回调传给 `connect()`，避免在回调里引用尚未赋值的 `peer`。

**等待和重连**

- 等待对端时，服务端单轮配对窗口约为 60 秒。设置 `timeoutMs: 0` 后，单轮到期或网络暂时中断时 SDK 会重试，间隔最长 30 秒。
- 匹配成功后，正整数超时包含前面的等待时间。设为 `0` 时最多再等 60 秒完成协商和认证，服务端可能更早关闭本轮。
- 连接建立后没有 60 秒限制。认证失败、协议错误或匹配后断线时，SDK 不会自动重连。

### `Peer`

| 方法 | 用途 |
| --- | --- |
| `await peer.send(data)` | 发送字符串或 `Uint8Array`，单条消息编码后最多 4 MiB。成功表示已在本地排队 |
| `peer.onText(handler)` | 订阅 UTF-8 文本 |
| `peer.onMessage(handler)` | 订阅原始字节 |
| `peer.onClose(handler)` | 监听关闭 |
| `peer.onError(handler)` | 监听数据通道错误，回调接收 `Error` |
| `peer.getStats()` | 同步读取连接状态、路径模式和收发字节数 |
| `await peer.connectionDetails()` | 查询 ICE 和路径诊断，结果可能包含网络地址 |
| `await peer.close()` | 关闭连接并释放资源，可重复调用 |

订阅方法返回取消订阅函数。回调中未捕获的同步异常会关闭连接。文本和二进制共用同一通道，同时注册两种回调会收到同一条消息的两种表示。

要测试二进制收发，将单机自测的 `try` 块内容替换为以下代码。

```js
const received = new Promise(resolve => b.onMessage(resolve))
await a.send(new Uint8Array([1, 2, 3]))
console.log((await received).length) // 3
```

## 排错

| 现象或错误码 | 先检查什么 |
| --- | --- |
| 找不到默认导出或 `connect()` | 确认安装的版本包含高层 API。测试源码分支时，在已安装依赖的仓库根目录执行 `npm pack ./packages/p2p`，用生成的 `.tgz` 路径替换安装命令中的 SDK 包名 |
| 一直等待或 `P2P_TIMEOUT` | 两端是否使用同一把密钥和同一信令服务，网络是否允许 WebRTC 直连 |
| `RTC_UNAVAILABLE` | 检查是否使用独立 Node.js 进程、设置了 `ELECTRON_RUN_AS_NODE=1` 并安装了适用的 `@roamhq/wrtc` |
| `P2P_SIGNAL_FAILED` | 检查地址、TLS 证书、浏览器 Origin 和反向代理的 WebSocket 配置 |
| `P2P_SIGNAL_CLOSED` | 检查服务端等待期限、连接限制和同一密钥的并发使用情况 |
| `P2P_INVALID_SIGNAL` | 检查自托管服务的信令协议及是否下发了不受支持的 TURN 配置 |
| `RTC_ABORTED` | 应用取消了连接请求 |

使用 `try/catch` 处理连接和发送失败。参数校验和认证错误可能没有 `code`。需要确认送达时，请由接收方发回业务回执，避免在结果未知时直接重发。
