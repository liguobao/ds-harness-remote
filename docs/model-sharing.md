# 跨端模型借出 / 借用（model-sharing）

在 [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 既有的 Noise 加密通道上，增加「A 端借出模型、B 端借用模型」的能力。

两端都装上本插件后：

- **A 端**选择「我要共享哪些模型」，请求由 A 端本地代发，使用 A 端已配好的 provider 与凭据。谁能借用不在这里逐个配置：它跟随本插件既有的「是否允许被控」开关。
- **B 端**配置「我要借用哪台设备的哪些模型」，借到的模型出现在 DSH 模型选择器中，**provider 显示名为 A 的设备名**（沿用 Remote 插件已有的设备名），其下列出具体模型。
- **B 端拿不到 A 的任何凭据**；每一次调用消耗的是 A 端账号的额度。

## 快速开始

先完成 Remote 本身的接入（两端登录同一账号、互相可见设备），然后：

配置入口是**插件详情页的「模型共享」区块**（设置 → 插件 → 本插件）。CLI 也可用：

```bash
# A 端（借出方）
dsh plugin --profile desktop exec ds-harness-remote model-share host-enable true
dsh plugin --profile desktop exec ds-harness-remote model-share host-grant workbuddy-global

# B 端（借用方）—— hostId 用 remote_list_hosts 返回的设备 id
dsh plugin --profile desktop exec ds-harness-remote model-share borrow-enable <hostId> true "A 的机器名"

# 查看当前生效策略
dsh plugin --profile desktop exec ds-harness-remote model-share show
```

- `host-grant <provider>` 不写模型 = 借出该 provider 的全部模型（`provider::*`）；写了模型 = 只借出列出的那些。
- 借出方只需选择**共享哪些模型**，不需要再逐个勾选设备：谁能用由插件既有的「是否允许被控」开关（`hostControl.enabled`）决定。不允许被远程控制的设备，也不会出借自己的模型。
- 借用到本地的模型在选择器里显示为 `来源 provider / 模型名`（如 `workbuddy / Hy4Flash`），以区分跨 provider 的同名模型。

## 配置项

策略存放在 `$DSH_HOME/ds-harness-remote/model-share.json`（与 Remote 身份目录同级），结构：

```jsonc
{
  "version": 1,
  "host": {                       // A 端：共享策略
    "enabled": true,              // 总开关
    "models": [                   // 共享的模型路由（扁平集合）
      "workbuddy-global::*",      // ::* = 该 provider 全部
      "anthropic::claude-sonnet-4-5"
    ],
    "maxConcurrent": 2            // 全局并发上限，1..16
  },
  "borrower": {                   // B 端：借用策略
    "sources": {
      "<hostDeviceId>": {
        "enabled": true,
        "models": [],             // 空 = 借该 Host 共享的全部；非空 = 只借这些
        "hostName": "A 的机器名"   // 离线时也保留显示名
      }
    }
  }
}
```

`host.enabled` 是共享总开关（CLI `host-enable` 控制）。`cordis.patch.yml` 里的 `modelShare.enabled` 可整体关掉这项能力。文件变化会被监听并自动重载，改完不需要重启。

旧版本文件里的 `allowedDevices`、每条规则的 `devices`，以及 `rules: [{ models }]` 结构会被自动迁移：设备字段丢弃（访问控制统一由「是否允许被控」开关承担），规则里的模型合并进扁平的 `models` 列表，因此升级不会丢失已共享的模型。

### 访问边界与撤销语义

借出与「允许被控」共用同一个开关，`model.share.list`（列出目录）和 `model.share.open`（发起调用）都会实时检查它：

| 状态 | 目录 | 新调用 | 已在运行的流 |
|---|---|---|---|
| 「允许被控」关闭 | 返回空目录 | `PERMISSION_DENIED` | 全部中止，并发额度归还 |
| `host.enabled=false` 或共享模型被清空 | 返回空目录 | `PERMISSION_DENIED` | 全部中止，并发额度归还 |
| 仅移除部分共享模型 | 更新后目录 | 按新目录判定 | **只中止使用被移除模型的流**，其余继续运行 |
| 借出方某个 provider 目录临时读取失败 | 标记 `incomplete` 的部分目录 | 按已有目录判定 | **不中止、不撤销 provider**，下次同步重试 |
| 仅修改来源设备显示名 | 不变 | 不变 | **不中止**，连接与流保持不变 |

关闭共享或撤销授权时，已经在跑的流**会被主动中止**而不是放任跑完：操作者刚表示本机不应再被远程使用，继续替对方消耗模型与之矛盾。借用方看到的是正常的 `cancelled` 结束（不是挂起）。

撤销时有**两个不同的上限**，归还时机也不同，不要混为一谈：

- **流记录保留上限**（`retained`，最多 32 条）：等待借用方读取的流记录数。中止时立即归还。
- **运行并发上限**（`active`，`maxConcurrent`）：底层 provider 调用实际仍在进行的数量。要等调用真正退出才归还。

所以被中止的调用若仍在响应取消，运行并发会短暂继续占用，随后自然恢复——这是刻意的，避免在 provider 尚未退出时就放过新请求、超出真实并发。

移除单个模型只影响使用它的调用，不会打断仍在共享的模型上的回复。设置页、CLI 与手改 JSON 文件走同一个入口（`ModelShareHost.applyPolicy`），三者的撤销行为一致。

**临时失败与真实撤销要区分开。** 借出方某个 provider 的模型目录读不出来时，`model.share.list` 会带上 `incomplete: true`，即使其他 provider 的目录读到了。借用方此时**整体保留上一次的完整目录**：既不移除失败 provider 的模型，也不添加这次的部分结果。理由是部分目录看起来和"对方停止共享这些模型"完全一样，而对方并没有这么说。等待下一次收到完整目录时再整体替换，新增与移除都会正常反映。这一路径下现有 provider 与承载回复的连接都不动，正在进行的回复不受影响。

只有在收到**确定性**结果时才改变目录：完整目录按新内容更新；确定性的空目录才视为撤销。关闭共享、关闭被控仍走前述撤销逻辑，不会因为保留目录而让已撤销的模型继续可调用。改设备显示名同理，只更新名称、复用同一条连接。

## 错误如何呈现给借用方

两类错误分开处理，避免用一个来源去解释另一个来源的问题。

**provider 返回的错误转发，逐字保留（超长文本按协议截断）。** 借出方调用本地 provider 失败时，provider 自己的错误对象不做改写地到达借用方，借用方也不再改写，因此借用调用报告的原因与直接使用该 provider 一致。唯一的例外是长度：`code` 超过 128、`message` 超过 4096、`requestId` 超过 256 字符时会被截断，否则借用方解析响应会失败、整条流会被误报成传输错误。转发的字段与 DSH 的 `LlmFailure` 对齐：除 `code` 与 `message` 外，还包括 `status`、`providerRetryAfterMs`、`requestId`、`offloadImages`。这些字段不只是展示用——例如 `IMAGE_OFFLOAD_REQUIRED` 要配合 `offloadImages`，借用方才能执行与本地相同的图片卸载并重试；`providerRetryAfterMs` 用于退避。

两条路径的载体不同：流式 `finish` 时终态 chunk 在 `chunks` 里，它的失败字段同时也是 `finished.failure`（同一个对象，内容一致）；抛出异常时则**只有** `finished.failure`，`chunks` 里不会有终态 chunk。一次调用只产生一个终态。

**模型共享自身的问题由本层给出可操作提示：**

| 场景 | 借用方得到的信息 |
|---|---|
| 借出设备离线或连接中断 | 哪台设备不可用、需要恢复连接；不自动重放本次调用 |
| 被控关闭、共享关闭或该模型不再共享 | 模型当前不可借用，提示检查对方设置或刷新目录 |
| 共享并发已满 | 当前并发已满，可等待已有调用结束或调整对方限制 |
| 流已取消、过期或对方重启 | 本次流已结束、不能续读；需要用户重新发起 |
| 共享流缓冲超限 | 说明这是模型共享传输的缓冲限制，不是 provider 的原始错误 |

这些提示只由明确的共享层或传输层错误码触发，不会把未知错误猜成其中某一种。

**两类未知错误要分开看：**

- **provider 在流中报的错**（`finish` chunk 里的失败）走转发，保留 provider 自己的错误码与全部结构化字段（超长文本按协议截断）；模型共享层不做改写。
- **Host 的 RPC 拒绝**（例如 `open` 被拒绝且原因不在已知共享层错误之列）会以 `BORROW_HOST_FAILED` 呈现，保留 Host 给出的**消息文本**，但**不保留**其错误码——这类错误由本层决定如何呈现，而不是逐字透传。

向借用方转发错误**不意味着写入日志**：借用方日志只记录错误码，不记录 provider 文本、凭据或请求内容。

## 图片附件如何跨设备

对话里的图片块携带的是 `ImageAttachmentRef`，其中 `attachmentId` 是**本机附件存储的不透明句柄**（内容寻址的 sha256），不是字节，也不是可跨设备引用的地址。因此借用时不能直接把这个 ID 转给借出方——对方存储里没有这个对象，组装 provider 请求时会以 `ATTACHMENT_NOT_FOUND` 失败，表现为「图片附件丢失」。

处理方式是**按需复制字节并在借出方重建引用**：

```text
B 端 RemoteModelAdapter.stream()
  → 扫描 messages，挑出 type=image 且 offloaded!==true 的块
  → 本机 attachments.readImage(完整引用) 读字节
  → model.share.attach { mediaType, data }（走同一条借用连接）
  → A 端 ctx.attachments.saveImage() 存入 A 的附件存储
  → 返回 A 保存后的【完整引用】（规范化后的 id、格式、字节数、尺寸）
  → 把块里的 attachment 整份换成 A 的引用，再发 model.share.open
```

这里只替换 `attachmentId` 是不够的：`saveImage` 会规范化图片，格式、字节数与尺寸都可能变化，而 A 读取时会按这些字段校验，因此必须使用 A 返回的整份引用。

要点：

- **不复用 `api/session/uploadFileBinary`**：那条路由按 `sessionId` 解析 **Agent**，而借用调用在借出方没有会话，会被拒绝。因此新增 `model.share.attach`，直接调用借出方的 `saveImage`。
- **只复制模型真正需要的图片**。`offloaded === true` 的块在上游已被替换成文本占位，不参与请求，因此跳过。
- **同一附件只传一次**，按本地 `attachmentId` 在适配器内缓存。
- **副本丢失可自动恢复**：借出方报告 `ATTACHMENT_NOT_FOUND` 时丢弃缓存并重传重试一次；只在该失败是唯一输出时重试，绝不重复已产生的回复内容。其他错误原样透传，不重试。
- **走借用连接**（与 `model.share.list` 同一条），避免同设备第二条连接挤掉正在运行的流。
- **大小上限与提示**：`model.share.attach` 走既有的加密 RPC 通道，限制取**协商后的单条消息上限**（`remote.secure.16m.v1`，16 MiB），而不是协商前的 4 MiB 默认值——借用连接在建链时已完成协商。据此 base64 数据限制在 `MODEL_SHARE_ATTACH_MAX_BASE64`（12 MiB），对应原始图片约 **9 MiB**，对截图和常见照片足够。借用端在**发送前**检查原始字节，超限直接给出「约 X MiB，超过 Y MiB 单图上限」的中文提示并建议压缩或改用本地模型，不会让它撞上传输层的通用报错。
- **写入受借出策略约束**：`attach` 要求「允许被控」开启 **且** `host.enabled` 为真、至少共享一个模型。图片只为服务借用调用而传输，因此关闭共享的 Host 不接受该写入。
- **没有总量配额，这一点如实说明**：`AttachmentStore` 不提供删除接口，因此本插件既无法回收已写入的图片对象，也无法给出可执行的累计上限——只删内存记录不会释放磁盘对象，重连还会重新获得额度。真实生效的边界只有两层：单张大小受协商消息上限约束，以及上面的策略门控。写入的图片是借出方附件存储中的内容寻址对象，**本插件不会清理，DSH 是否回收及何时回收尚未确认**。多图不受张数限制。
- 这条写入已作为第八类受限写入记录在仓库 `AGENTS.md` 中，并注明不做总量配额与清理，以免文档与实现不一致。

### 借出方图片存在哪里

借出设备上保存的是图片的**副本**，由本插件在借用时写入；借用设备原有的附件对象仍在原地，不会被移动或删除。副本位置由借出方 DSH 的 home 目录决定：

| 平台 | 默认路径 |
|---|---|
| macOS / Linux | `~/.dsh/attachments/v1/` |
| Windows | `%USERPROFILE%\.dsh\attachments\v1\` |

若借出方设置了 `DSH_HOME`，实际位置是 `$DSH_HOME/attachments/v1/`。目录内是按内容寻址（sha256）命名的对象，没有原始文件名——这是 DSH 附件存储的固定布局，本插件不改变它。

要确认某台借出设备上的准确位置，在**那台设备**上执行：

```bash
# macOS / Linux
ls "${DSH_HOME:-$HOME/.dsh}/attachments/v1"

# Windows PowerShell
dir "$(if ($env:DSH_HOME) { $env:DSH_HOME } else { $env:USERPROFILE + '\.dsh' })\attachments\v1"
```

这些对象**不会被本插件清理**。`AttachmentStore` 接口本身没有删除方法，本插件也没有实现任何回收逻辑；调用取消或失败后图片同样会留下。DSH 是否以及何时回收这些对象**尚未确认**——`dsh-attachment` 包内没有任何清理实现，因此不能假定它们会自动消失。如果借出方磁盘占用需要控制，应自行清理该目录。

副本被清理后不会导致对话永久失效：借用端的引用缓存按本机附件 ID 记录，一旦借出方报告 `ATTACHMENT_NOT_FOUND`，插件会丢弃该缓存并**自动重传重试一次**，因此下一轮会重新复制一份。由于附件存储是内容寻址的，若对象其实还在，重新上传不会产生第二份副本——只是多一次网络往返。
- **准备过程响应取消**：读取与上传之间会检查取消信号，用户取消后不再继续处理剩余图片；发起 `open` 前也会再确认一次，不会让借出方启动已取消的调用。
- **不改写调用方数据**：消息数组与图片块按写时复制处理。
- **同一消息的多张图片全部改写**，不会只保留最后一张。
- 借出方关闭「允许被控」时该接口同样返回 `PERMISSION_DENIED`，与目录和调用保持一致。


## 工作原理

```text
B 端 DSH 模型选择器
  → RemoteModelAdapter.stream()          B 端，实现 LlmAdapter
  → model.share.open / chunk / close     走既有 Noise 加密通道
  → A 端 RpcRouter → ModelShareHost
  → ctx.llm.stream({ provider, model })  复用 A 端已配置 provider
  → 上游模型 API                         凭据只在 A 端
```

- agent 循环、工具执行、会话日志、压缩全部在 **B 本地**；过网的只有模型请求与 chunk 流。
- `StreamChunk` 本身是纯 JSON 结构，原样跨通道传输，无需二次编码。
- 借用端使用**连接持有型 transport**：一次借用流（open → chunk → close）全程复用同一条 Remote 连接。流状态按连接隔离，因此不能像普通工具调用那样每次 RPC 新建连接。
- **同步时机**：B 端开启借用后立即拉取一次；借出方改了规则后，B 端最多 60 秒内感知（周期刷新）；上次同步失败时改为 15 秒重试以便快速恢复；借用中若发现模型被删或连接断开，触发 `onStale` 立即重同步。没有借用关系的两端之间没有任何流量。

### RPC 方法

全部走既有加密通道，方法名加入 Host 白名单，能力名 `model.share.v1` 通过 `harness.transport.describe` 宣告。

| 方法 | 方向 | 说明 |
|---|---|---|
| `model.share.list` | B → A | 返回 A 共享的模型目录 |
| `model.share.open` | B → A | 开始一次流式推理 |
| `model.share.chunk` | B → A | 长轮询拉取增量 chunk |
| `model.share.close` | B → A | 取消并释放 |
| `model.share.attach` | B → A | 把图片字节存到借出方，返回其附件引用 |

## 安全边界

1. **凭据不出 A 端**：RPC 参数中没有任何 A 端 provider 配置、endpoint 或密钥。具体传的是模型路由、流 id、消息内容，以及可选的工具、温度、最大 token、停止词和思考强度等调用参数。
2. **A 端二次校验**：B 端传来的 `modelId` 在 A 端 `open` 入口重新对照共享集合与「允许被控」开关校验。B 端的模型列表只是 UI 过滤，不构成授权。
3. **设备身份不可伪造**：`ModelShareHost` 在构造时绑定当前连接已认证的 `peerDeviceId`，RPC 参数无法指定别的身份；能否使用还取决于本机的「允许被控」开关。
4. **并发限流**：超过 `maxConcurrent` 返回 `RATE_LIMITED`。
5. **日志红线**：沿用上游约定，只记 `(deviceId, provider, model, 时长)`，不记 prompt 内容。
6. **流缓冲上限**：每条流最多缓存 512 KiB 或 512 个增量；借用方未及时读取导致超限时，借出方取消该调用并返回错误。
7. **错误提示**：provider 的错误不做改写地转发（超长文本按协议截断），借用方看到与直接使用该 provider 一致的失败原因；模型共享自身的问题（连接、授权、并发、流失效、缓冲上限）由本层给出可操作提示。日志只记错误码，不记 provider 文本。

## 代码位置

功能主体集中在独立目录，少量接入点分布在上游文件中：

```text
packages/plugin/src/model-share/
  protocol.ts             RPC 方法名、capability、zod schema
  settings-store.ts       策略持久化（原子写 + 文件监听热重载）
  host.ts                 A 端：共享集合与「允许被控」校验 + 代发推理 + 撤销
  adapter.ts              B 端：LlmAdapter 实现
  borrower.ts             B 端：provider 注册/撤销
  borrower-coordinator.ts B 端运行时：注册、transport、定时器、watcher 的归属者
  failures.ts             借用失败的分类与提示
  policy.ts               CLI 命令背后的策略操作
  index.ts                统一导出
```

目录之外的接入点包括：`rpc-router.ts` 的方法白名单与借出侧分发、`client-runtime.ts` 的借用连接与远程工具复用、`index.ts` 的运行时装配与撤销入口、`control-runtime.ts` 的 `modelshare.get/set` 端点，以及客户端设置页 `client/model-sharing.ts` 与 `client-locale.ts` 的文案。

连接与生命周期的归属原则：

- **共享连接的持有者是 `ModelShareHost`**（借出侧）与 `createModelShareTransport`（借用侧），后者把当前连接登记到 `borrowHeld`，供远程工具复用，避免同设备第二条连接挤掉流。
- **借用侧的一切生命周期由 `BorrowerCoordinator` 拥有**：provider 注册、每个 Host 的 transport、同步定时器、store watcher。`close()` 是唯一出口，服务器切换与插件卸载都只调它。
- **借出侧的每个 `ModelShareHost` 绑定一条已认证连接**，连接关闭时通过 `closeAll()` 的钩子从 `modelShareHosts` 注销，集合只保留活连接。

## 验证

```bash
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
cd packages/plugin
pnpm exec tsc -p tsconfig.json --noEmit
pnpm exec vitest run tests/model-share.test.ts tests/model-share-control.test.ts
cd ../..
node scripts/verify-dsh-plugin.mjs
```
