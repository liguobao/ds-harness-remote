# ds-harness-remote-p2p

**基于 WebRTC 的多端 P2P 通信 SDK。** 不同设备上的应用可以直接收发文本和二进制消息。SDK 自动完成配对、双向认证和消息分片，按发送顺序交付消息。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

// 两端使用相同的 key，任意一端都可以先连接。
const peer = await dsHarnessRemote.connect({ key, onText: console.log })
await peer.send('Hello')
```

[安装](#安装) · [快速开始](#快速开始) · [API](#api) · [信令服务器](#信令服务器) · [错误处理](#错误处理)

## 安装

SDK 提供浏览器和 Node.js 入口，采用 ESM 格式，内置 TypeScript 类型声明。其他具备 WebSocket 和 Web Crypto 等 Web API 的 JavaScript 运行环境可通过 `factory` 适配 WebRTC。

| 运行环境 | 安装命令 |
| --- | --- |
| 浏览器（HTTPS 或 localhost） | `npm install ds-harness-remote-p2p` |
| Node.js 22+ | `npm install ds-harness-remote-p2p @roamhq/wrtc` |

## 快速开始

每次调用 `connect()` 建立一条点对点连接。同一设备可以同时连接多个对端，每个对端使用独立的 `Peer` 和密钥。

应用负责设备授权和密钥分发。为一对设备生成一把密钥，通过应用已有的可信渠道分发给双方。已有密钥可以直接使用，格式见下方 [API](#api)。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const key = dsHarnessRemote.generateKey() // 只在一端生成一次
```

**浏览器**　在前端项目中运行，按提示输入共享密钥。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const key = prompt('粘贴共享密钥')?.trim()
if (!key) throw new Error('缺少共享密钥')

const peer = await dsHarnessRemote.connect({ key, onText: console.log })
await peer.send('你好，我是浏览器')
```

**Node.js**　通过环境变量 `P2P_KEY` 提供同一把密钥。保存为 `peer.mjs`，用 `ELECTRON_RUN_AS_NODE=1 node peer.mjs` 启动。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const key = process.env.P2P_KEY
if (!key) throw new Error('缺少 P2P_KEY')

const peer = await dsHarnessRemote.connect({ key, onText: console.log })
await peer.send('你好，我是 Node.js')
```

默认情况下，两端需在 60 秒内完成配对和协商。连接成功后，双方的控制台各自显示对方的问候。通信结束时调用 `await peer.close()`。

## API

### `dsHarnessRemote.generateKey(): string`

生成 32 字节随机密钥，返回 43 个字符的无填充 Base64URL 字符串。也可由应用使用密码学安全随机数生成器生成。每对设备使用独立密钥，避免写进源码、URL 或日志。

### `dsHarnessRemote.connect(options): Promise<Peer>`

完成双向认证且数据通道可用后返回 `Peer`。只有 `key` 必填。建议在连接时传入接收回调，以免错过对端立即发出的第一条消息。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `key` | `string` 或 `Uint8Array` | 共享密钥，接受上述 Base64URL 字符串或 32 字节原始值。明显弱密钥会在联网前被拒绝 |
| `host` | `string` | 信令服务器地址，默认使用[共享服务器](#信令服务器) |
| `onText` | `(text: string) => void` | 每条消息按 UTF-8 解码后回调 |
| `onMessage` | `(bytes: Uint8Array) => void` | 每条消息按原始字节回调，包括文本的 UTF-8 字节 |
| `timeoutMs` | `number` | 默认 `60000` 毫秒，正整数限制单次配对与协商的总时间。设为 `0` 可[无限等待对端](#无限等待对端) |
| `signal` | `AbortSignal` | 取消正在进行的连接。已连接时使用 `peer.close()` |
| `factory` | `RtcPeerConnectionFactory` | 自定义 WebRTC 实现，通常可省略 |

也可使用具名导出 `connect`、`generateKey` 和类型 `ConnectOptions`、`Peer`。

### 无限等待对端

常驻进程可以设置 `timeoutMs: 0`。另一端可以照常调用 `connect({ key })`，无需同时启用无限等待。

```js
const controller = new AbortController()
const pending = dsHarnessRemote.connect({
  key,
  timeoutMs: 0,
  signal: controller.signal,
  onText: console.log,
})

// 可在应用退出或用户取消时调用 controller.abort()
const peer = await pending
```

匹配前，单轮等待到期或网络暂时中断时，SDK 会用同一密钥重新连接原信令服务器。首次重试等待约 0.5～1 秒，连续快速失败时逐步延长并加入随机延迟，最长 30 秒。取消等待会立即停止重试，`pending` 以 `RTC_ABORTED` 拒绝。

匹配后 SDK 最多等待 60 秒完成协商和认证，服务器也可能更早结束本轮。协议错误、认证失败和匹配后的断线不会触发自动重试。已建立的连接没有 60 秒时限。

### `Peer`

| 方法 | 返回值 | 说明 |
| --- | --- | --- |
| `send(data)` | `Promise<void>` | 发送 `string` 或 `Uint8Array`。单条消息编码后最多 4 MiB，成功表示已在本地排队 |
| `onText(handler)` | `() => void` | 订阅 UTF-8 文本 |
| `onMessage(handler)` | `() => void` | 订阅原始字节 |
| `onError(handler)` | `() => void` | 订阅数据通道错误，回调接收 `Error` |
| `onClose(handler)` | `() => void` | 订阅连接关闭事件 |
| `getStats()` | `RtcTransportStats` | 读取连接状态、路径模式和收发字节数 |
| `connectionDetails()` | `Promise<RtcConnectionDetails>` | 查询 ICE 状态、候选路径和可用的网络指标 |
| `close()` | `Promise<void>` | 关闭连接并释放资源，可重复调用 |

所有订阅方法都返回取消订阅函数。文本和二进制共用一个通道，两种回调都会收到同一条消息。传输二进制时通常只注册 `onMessage`。

```js
const peer = await dsHarnessRemote.connect({
  key,
  onMessage: bytes => console.log('收到字节数', bytes.length),
})

const unsubscribe = peer.onClose(() => console.log('连接已关闭'))
await peer.send(new Uint8Array([1, 2, 3]))
// 不再需要关闭通知时调用 unsubscribe()
```

## 信令服务器

**共享服务器**　省略 `host` 即连接 `wss://share.r2049.cn/ws/v1/p2p`，无需注册账号或部署服务。

**自托管服务器**　两端指定同一个 `host`。SDK 自动补全 `/ws/v1/p2p`，连接失败时不会切换到共享服务器。

```js
const peer = await dsHarnessRemote.connect({
  host: 'wss://signal.example.com',
  key,
  onText: console.log,
})
```

使用[自托管 Server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令) 时，设置 `DSH_SERVER_P2P_ENABLED=1`，让反向代理转发该路径的 WebSocket 升级请求。浏览器页面的来源须与 `DSH_SERVER_PUBLIC_URL` 一致。

两种服务器都只负责配对和交换连接信息。服务器可见配对标识、SDP 和 ICE 候选，收不到原始密钥。认证完成后，信令连接关闭，应用数据通过 WebRTC 直传。SDK 使用 STUN 尝试直连，不提供 TURN 或其他中继兜底。

## 错误处理

用 `try/catch` 处理 `connect()` 和 `send()` 的失败。部分错误提供 `code`，参数校验和认证错误可能没有该字段。

| 常见错误码 | 处理建议 |
| --- | --- |
| `P2P_TIMEOUT` | 确认两端在等待时间内使用同一把密钥、同一信令服务，并检查网络是否允许直连 |
| `P2P_SIGNAL_FAILED`、`P2P_SIGNAL_CLOSED` | 检查信令地址、TLS 证书和反向代理的 WebSocket 配置 |
| `RTC_UNAVAILABLE` | 检查 Node.js 启动命令以及当前平台的 `@roamhq/wrtc` 安装情况 |
| `RTC_ABORTED` | 连接已取消，无需重试 |

断开后需重新调用 `connect()`。如果业务需要确认对方已收到消息，请在应用层实现回执。
