# ds-harness-remote-p2p

基于 WebRTC 的多端 P2P 通信 SDK。在浏览器和 Node.js 中调用 `dsHarnessRemote.connect({ pairKey })`，用双方共享的密钥建立直连，按序收发文本和二进制消息。

默认使用[共享信令服务器](#信令服务器)，无需账号。每个 `Peer` 对应一个远端设备。SDK 使用 STUN 尝试直连，不提供 TURN 或 Relay 中继。

[安装](#安装) · [运行示例](#运行示例) · [连接两台设备](#连接两台设备) · [信令服务器](#信令服务器) · [API](#api) · [排错](#排错)

## 安装

> 本文使用默认导出 `dsHarnessRemote`。测试源码分支时，在已安装依赖的仓库根目录运行 `npm pack ./packages/p2p`，再用生成的 `.tgz` 文件路径替换下方命令中的 SDK 包名。

SDK 使用 ESM，内置 TypeScript 声明。浏览器示例适用于支持 npm 导入的前端项目，页面需通过 HTTPS 或 localhost 加载。

```sh
# 浏览器
npm install ds-harness-remote-p2p

# Node.js 22+，使用原生 WebRTC 模块
npm install ds-harness-remote-p2p @roamhq/wrtc
```

## 运行示例

用一个 Node.js 进程模拟两端，验证安装、配对和消息收发。示例会访问共享信令服务器。保存为 `hello.mjs`。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const pairKey = dsHarnessRemote.generatePairKey() // 也可以由应用自行生成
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

```sh
ELECTRON_RUN_AS_NODE=1 node hello.mjs
```

终端输出 `hello` 后退出。示例等到接收端收到消息才关闭连接，因为 `await peer.send()` 只表示消息已在本地排队。

## 连接两台设备

**`pairKey` 可以由应用自行生成，也可以由已有的密钥管理服务提供。** SDK 提供的 `dsHarnessRemote.generatePairKey()` 是可选的。浏览器和 Node.js 都可以用 Web Crypto 生成 32 字节的安全随机密钥。

```js
const pairKey = crypto.getRandomValues(new Uint8Array(32))
```

每对设备只需生成一把密钥。两端使用同一把密钥，可以直接传入 `Uint8Array`，也可以将它编码为无填充的 Base64URL 字符串（43 个字符）。

应用负责设备授权和密钥的可信分发，SDK 验证双方持有同一把密钥。连接多台设备时，每对设备使用独立密钥。不要把密钥写进源码、URL 或日志。

### Node.js 等待连接

将密钥以无填充 Base64URL 字符串注入环境变量 `P2P_KEY`。把代码保存为 `node-peer.mjs`，用 `ELECTRON_RUN_AS_NODE=1 node node-peer.mjs` 启动。这里用 `timeoutMs: 0` 让 Node.js 持续等待浏览器上线。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const pairKey = process.env.P2P_KEY
if (!pairKey) throw new Error('缺少 P2P_KEY')

const peer = await dsHarnessRemote.connect({
  pairKey,
  timeoutMs: 0,
  onText(text) {
    if (text === 'ping') console.log('收到 ping')
  },
})

await peer.send('ready')
peer.onClose(() => console.log('连接已关闭'))
```

### 浏览器发起通信

在前端项目中导出以下函数。应用取得密钥后调用 `connectDevice(pairKey)`。浏览器收到 `ready`，Node.js 收到 `ping`。之后可以继续调用 `peer.send()`，结束时调用 `await peer.close()`。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

export async function connectDevice(pairKey) {
  const peer = await dsHarnessRemote.connect({
    pairKey,
    onText(text) {
      if (text === 'ready') console.log('设备已就绪')
    },
  })
  await peer.send('ping')
  return peer
}
```

**首条消息可能早于 `await connect()` 完成。** 在连接参数里传入接收回调，避免在回调中引用还未赋值的 `peer`。

## 信令服务器

| 场景 | 两端的配置 |
| --- | --- |
| 共享服务 | `dsHarnessRemote.connect({ pairKey })`，默认连接 `wss://share.r2049.cn/ws/v1/p2p` |
| 自托管 | `dsHarnessRemote.connect({ pairKey, host: 'wss://signal.example.com' })`，仅连接指定服务 |

信令服务器交换配对标识、SDP 和 ICE 候选，不接收原始密钥。认证完成后，SDK 断开信令连接，应用数据在两端之间直接传输。

[自托管 Server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令) 需开启 `DSH_SERVER_P2P_ENABLED=1`，由反向代理转发 `/ws/v1/p2p` 的 WebSocket 升级请求。浏览器的 Origin 须匹配 `DSH_SERVER_PUBLIC_URL`。跨网络连接时配置 `DSH_SERVER_STUN_URLS`，留空时只有本机候选地址。

## API

除默认导出 `dsHarnessRemote` 外，也可按需导入 `connect`、`generatePairKey` 和 TypeScript 类型 `ConnectOptions`、`Peer`。

### `dsHarnessRemote.generatePairKey(): string`

可选的密钥生成方法。生成 32 字节随机密钥，返回 43 个字符的无填充 Base64URL 字符串。已有密钥时，直接调用 `connect({ pairKey })`。

### `dsHarnessRemote.connect(options: ConnectOptions): Promise<Peer>`

完成配对、WebRTC 协商和双向认证后返回连接。只有 `pairKey` 必填。

| 参数 | 类型 | 行为 |
| --- | --- | --- |
| `pairKey` | `string` 或 `Uint8Array` | 由应用或 SDK 生成的 32 字节随机密钥，支持原始字节或无填充 Base64URL 编码。拒绝明显弱值 |
| `host` | `string` | 默认使用共享服务。接受 WSS 或 HTTPS 地址，路径留空或使用 `/ws/v1/p2p`，不带查询参数。仅回环地址支持明文 WS |
| `onText` | `(text: string) => void` | 按 UTF-8 解码每条消息 |
| `onMessage` | `(bytes: Uint8Array) => void` | 接收每条消息的原始字节，包括文本 |
| `timeoutMs` | `number` | 默认 `60000`。正整数限制单轮配对和协商的总时长，单位为毫秒。`0` 表示一直等待对端 |
| `signal` | `AbortSignal` | 取消等待或协商。连接建立后改用 `peer.close()` |
| `factory` | `RtcPeerConnectionFactory` | 注入自定义 WebRTC 实现，覆盖默认适配器 |

**等待与重连**

- 服务器单轮配对窗口约为 60 秒。设置 `timeoutMs: 120000` 也无法把服务端窗口延长至两分钟。
- `timeoutMs: 0` 只让等待对端的阶段持续下去。单轮到期或遇到可恢复的网络中断时，SDK 在原服务上重试，间隔最长 30 秒。传入 `controller.signal` 后，可用 `controller.abort()` 取消等待。
- 匹配后 SDK 最多再等 60 秒完成协商和认证，服务器可能更早结束本轮。连接建立后没有 60 秒时限。认证失败、协议错误或匹配后断线时，SDK 不会自动重连。

### `Peer`

| 方法 | 返回值 | 用途 |
| --- | --- | --- |
| `send(data)` | `Promise<void>` | 发送 `string` 或 `Uint8Array`，单条消息编码后最多 4 MiB，SDK 自动分片和重组 |
| `onText(handler)` | `() => void` | 订阅 UTF-8 文本 |
| `onMessage(handler)` | `() => void` | 订阅原始字节 |
| `onClose(handler)` | `() => void` | 监听连接关闭 |
| `onError(handler)` | `() => void` | 监听数据通道错误，回调接收 `Error` |
| `getStats()` | `RtcTransportStats` | 同步读取 `connected`、`mode`、`bytesSent`、`bytesReceived` |
| `connectionDetails()` | `Promise<RtcConnectionDetails>` | 获取 ICE 和路径诊断。结果可能包含网络地址 |
| `close()` | `Promise<void>` | 关闭连接并释放资源，可重复调用 |

订阅方法返回取消订阅函数。消息回调中未捕获的同步异常会关闭连接。文本和二进制共享一个通道，注册两种回调会收到同一条消息的两种表示。二进制协议通常只需要 `onMessage`。

```js
// 在上面的单进程示例中，用这段代码替换 try 块内的文本收发
const received = new Promise(resolve => b.onMessage(resolve))
await a.send(new Uint8Array([1, 2, 3]))
console.log((await received).length) // 3
```

## 排错

如果导入失败或找不到 `generatePairKey()`，先检查项目实际安装的包。以下命令应输出 `function`。

```sh
node --input-type=module -e "import * as sdk from 'ds-harness-remote-p2p'; console.log(typeof sdk.default?.generatePairKey)"
```

用 `try/catch` 处理 `connect()` 和 `send()` 的失败。参数校验和认证错误可能没有 `code`。如果业务需要确认送达，请实现应用层回执，避免在结果未知时直接重发。

| 错误码 | 优先检查 |
| --- | --- |
| `RTC_UNAVAILABLE` | 使用独立 Node.js 进程，检查启动命令中的环境变量和 `@roamhq/wrtc` 的平台支持 |
| `P2P_SIGNAL_FAILED` | 信令地址、TLS 证书、浏览器 Origin 和反向代理的 WebSocket 配置 |
| `P2P_SIGNAL_CLOSED` | 信令提前关闭。检查服务端等待期限、连接限制以及该密钥是否已有两个对端在配对 |
| `P2P_INVALID_SIGNAL` | 自托管端点是否支持对应的 P2P 信令协议，是否下发了不支持的 TURN 配置 |
| `P2P_TIMEOUT` | 两端的密钥与信令地址是否相同，网络是否允许 WebRTC 直连 |
| `RTC_ABORTED` | 应用已取消连接请求 |
