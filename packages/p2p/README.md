# ds-harness-remote-p2p

Node.js 和浏览器用同一段代码直连。两端使用同一把密钥，谁先连接都可以。

```js
import dsHarnessRemote from 'ds-harness-remote-p2p'

const peer = await dsHarnessRemote.connect({ key, onText: console.log })
await peer.send('你好')
```

## 安装

```sh
# 浏览器
npm install ds-harness-remote-p2p

# Node.js 22+，SDK 自动加载 WebRTC
npm install ds-harness-remote-p2p @roamhq/wrtc
```

如果已发布的包尚未提供默认导出，先在装好依赖的仓库根目录运行 `npm pack ./packages/p2p`，再用生成的压缩包路径替换上面的 SDK 包名。

## 把两端连起来

1. 两端使用同一个 `key`。可在一端调用一次 `dsHarnessRemote.generateKey()`，也可自行提供 由密码学安全随机数生成器产生的 32 字节密钥（`Uint8Array` 或无填充 Base64URL 字符串）。接入方负责可信分发和保管，每对设备单独生成，不要写进源码或日志。SDK 在联网前拒绝明显的重复、填充或等差序列。通过检查不代表密钥来源安全，请勿使用口令或口令的简单哈希。
2. 在 HTTPS 或 localhost 页面和独立 Node.js 进程中运行上面的代码。Node.js 启动命令为 `ELECTRON_RUN_AS_NODE=1 node peer.mjs`。默认配对等待时间为 60 秒，可用 `timeoutMs` 调整，或用 `signal` 取消。

`onText` 按 UTF-8 解码每条消息。传二进制时改用 `onMessage` 接收原始字节。

```js
const peer = await dsHarnessRemote.connect({ key, onMessage: bytes => consume(bytes) })
await peer.send(new Uint8Array([1, 2, 3]))
```

连接时传入回调可接收对端立即发出的第一条消息。用完调用 `await peer.close()`。双方认证成功后信令自动断开，数据走 WebRTC 直连，无 TURN 或中继兜底。

## 信令服务

默认连接 `wss://share.r2049.cn/ws/v1/p2p`，无需账号。信令服务可见配对标识、SDP 和 ICE 候选，原始密钥不会发送给服务端。

如需[自建 Server](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md#可选的独立-p2p-信令)，开启 `DSH_SERVER_P2P_ENABLED=1`，确保网页来源与 `DSH_SERVER_PUBLIC_URL` 一致。两端都指定相同的 `host`，失败时不会回退到公共服务。

```js
const peer = await dsHarnessRemote.connect({ host: 'wss://signal.example.com', key })
```
