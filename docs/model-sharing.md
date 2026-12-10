# 跨端模型借出 / 借用（model-sharing）

在 [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 既有的 Noise 加密通道上，增加「A 端借出模型、B 端借用模型」的能力。

两端都装上本插件后：

- **A 端**选择「我要共享哪些模型」，请求由 A 端本地代发，使用 A 端已配好的 provider 与凭据。谁能借用不在这里逐个配置：它跟随本插件既有的「是否允许被控」开关。
- **B 端**只需为某台设备打开借用开关。全部来源在模型选择器中**聚合为一个 provider「Remote Host」**，不再按设备拆分、也不显示来源渠道；每台设备的模型标签为「设备名 / 名称」，设备名取自 Remote 设备目录，与 Remote 管理页一致，改名后随之更新。
- **B 端拿不到 A 的任何凭据**；每一次调用消耗的是 A 端账号的额度。

## 快速开始

先完成 Remote 本身的接入（两端登录同一账号、互相可见设备），然后：

配置入口是**插件详情页的「模型共享」区块**（设置 → 插件 → 本插件）。CLI 也可用：

```bash
# A 端（借出方）：勾选要共享的模型
dsh plugin --profile desktop exec ds-harness-remote model-share share workbuddy-global::glm-4.6 anthropic::claude-sonnet-4-5

# B 端（借用方）—— hostId 用 remote_list_hosts 返回的设备 id
dsh plugin --profile desktop exec ds-harness-remote model-share borrow <hostId> true "A 的机器名"

# 查看当前设置
dsh plugin --profile desktop exec ds-harness-remote model-share show
```

- 借出方只需**勾选要共享的模型**：列表就是全部配置，不勾任何模型就是不共享，没有额外的启用开关。设置页里按 provider 分组，供应商标题旁的勾选框可一键全选/取消该供应商的所有模型。每个已勾选的模型右侧可填一个显示名称，借用方看到的就是它；留空用模型原名，失焦即生效，不需要保存。
- 谁能用不需要单独配置：由插件既有的「是否允许被控」开关（`hostControl.enabled`）决定。不允许被远程控制的设备，也不会出借自己的模型。
- 借用方只需**打开某台设备的借用开关**即可借到它共享的全部模型，没有按模型筛选的设置；开关旁有刷新按钮，可立即重新同步，不必再关掉重开。
- 借到的全部模型在选择器里聚合为一个 provider「Remote Host」，不再按设备或来源 provider 拆分。每个模型的标签为 `设备名 / 名称`（如 `我的笔记本 / Hy4Flash`），设备名与 Remote 设备目录一致。模型 id 内部为 `<hostId>::<路由键>`，因此不同设备即使设备名、供应商、模型名完全相同也不会冲突；标签允许重复，需要时可由借出方改名区分。

## 配置项

策略存放在 `$DSH_HOME/ds-harness-remote/model-share.json`（与 Remote 身份目录同级），结构：

```jsonc
{
  "version": 1,
  "host": {                       // A 端：共享哪些模型
    "models": [                   // 共享的模型路由；空 = 不共享任何模型
      "workbuddy-global::glm-4.6",
      "anthropic::claude-sonnet-4-5"
    ],
    "modelNames": {               // 可选：借用方看到的显示名，缺省用模型原名
      "workbuddy-global::glm-4.6": "GLM 4.6"
    },
    "maxConcurrent": 8            // 全局并发上限，1..32
  },
  "borrower": {                   // B 端：借用哪些设备
    "sources": {
      "<hostDeviceId>": {
        "enabled": true,          // 开关：开 = 借用该设备共享的全部模型
        "hostName": "A 的机器名"   // 离线时的回退显示名；在线时以设备目录为准并自动回写
      }
    }
  }
}
```

`cordis.patch.yml` 里的 `modelShare.enabled` 可整体关掉这项能力。文件变化会被监听并自动重载，改完不需要重启。

配置只有以上两组内容，没有第三套逻辑：**共享列表**决定借出什么，**设备开关**决定借入什么。旧文件里的 `allowedDevices`、`rules`、`devices` 以及借用端的 `models` 字段不再有任何作用，会被忽略；不需要迁移，直接按新结构覆盖即可。

### 访问边界与撤销语义

借出与「允许被控」共用同一个开关，`model.share.list`（列出目录）和 `model.share.open`（发起调用）都会实时检查它：

| 状态 | 目录 | 新调用 | 已在运行的流 |
|---|---|---|---|
| 「允许被控」关闭 | 返回空目录 | `PERMISSION_DENIED` | 全部中止，并发额度归还 |
| 共享模型列表为空 | 返回空目录 | `PERMISSION_DENIED` | 全部中止，并发额度归还 |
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

处理方式是**把字节交给借出方，在内存中服务这一次调用**：

```text
B 端 RemoteModelAdapter.stream()
  → 扫描 messages，挑出 type=image 且 offloaded!==true 的块
  → 本机 attachments.readImage(完整引用) 读字节
  → model.share.attach { streamId, attachmentId: "<streamId>:<本地id>", mediaType, data }
  → A 端存入该 stream 的内存登记表（不落盘）
  → 返回同一个 id（回显）
  → 把块里的 attachmentId 换成带 stream 前缀的 id，再发 model.share.open
```

借出方不写任何文件：字节存在该 stream 的内存记录里。provider 通过借出端附件服务上的读图包装读到它们——命中本 stream 登记的 id 就从内存返回，其余一律交还原方法——stream 释放时随之丢弃。运行时若提供请求级附件入口，同时经 `options.attachments` 传入 `RequestAttachmentStore`，有该入口时优先使用，见下节。

要点：

- **借出端全程不落盘**：不写入附件库，也不产生临时文件。图片只在该次调用的内存中停留。
- **id 带 stream 前缀**（`ms-<uuid>:<本地 attachmentId>`）：同一张图在两个并发借用调用里是两个不同条目，互不可见；借出方本机自己的图片 id 不带该前缀，且每条流只允许读取自己登记并归属同设备的图片，无法越权引用其他流、其他设备或借出方本地附件。
- **只传模型需要的图片**：`offloaded === true` 的块在请求中已被省略，不传其字节，借出端在 `open` 入口会先投影为文本占位，避免传给 provider。
- **同一调用内只传一次**：同一张图在本轮消息里出现多次时只发送一次。
- **不跨调用缓存**：借出方在 stream 结束时就释放字节，因此下一轮会重新发送。这是请求级存储的直接结果。
- **全局与单次双重预算**：单张上限 base64 12 MiB（约 9 MiB 原始），单次调用累计上限 20 MiB 原始字节（两端校验，超限整次调用失败）；借出端全局未开流暂存上限 64 MiB，且 `retained + pending <= 32`，未开流 `attach` 60 秒空闲回收，防止暂存请求绕过预算或无限积累。
- **图片先于 `open` 到达**：借用端组装请求时先发图片、再 `open`。借出端允许为尚未开启的 stream 暂存并在 `open` 时认领；准备与 `open` 阶段均传递 `AbortSignal`，取消、`open` 失败或连接关闭时立即清空暂存字节。
- **交付通道**：借出端在自己的附件服务上装一次读图包装，按 stream 登记解析器。provider 解析引用时，命中登记表的 id 从内存返回，未命中的一律交给原方法——因此本机图片与借出方自己的调用行为完全不变。`imageHostPath` 返回 `undefined`，`variantId` 为 `ephemeral:<id>`。没有可包装的附件服务时，`attach` 与带图 `open` 以 `UNSUPPORTED_CONTENT` 拒绝，不静默丢图。
- **前向兼容**：运行时若声明支持请求级附件（`supportsRequestAttachments`），同时通过 `options.attachments` 传入 `RequestAttachmentStore`（配合可选 `deriveRequestImage` 按路由 `target` 缩放编码）。两种通道并存，有请求级接口时由它优先，不再需要包装。
- **释放时机**：正常结束、provider 报错、借用方 `close`/取消、空闲超时回收、连接断开，全部走同一个 `release` 出口；该出口同时注销该 stream 的包装条目，释放后其 id 不再可解析。

### 与 DSH 运行时的关系

锁定版本 `@deepseek-ai/dsh-llm@0.2.3-alpha.3` 的 `GenerateOptions` 没有 `attachments` 字段，`LlmRuntime` 也没有 `supportsRequestAttachments` 标记，provider 仍通过全局 `ctx.get('attachments')` 解析附件——这就是上面那层包装存在的原因。

DSH 若在后续版本提供请求级附件入口，包装可以整体移除：

1. `GenerateOptions` 增加可选的请求级 `attachments: RequestAttachmentStore`。
2. `LlmRuntime` 增加 `supportsRequestAttachments: true`，并把该 store 透传到 provider 可读取的请求上下文（不得回退到全局服务）。
3. provider adapter 在组装请求时优先从请求级 store 读取图片引用，支持内存中的 `deriveRequestImage`（按目标尺寸缩放/重编码），`imageHostPath` 返回 `undefined`。

在此之前，跨设备图片共享通过包装通道工作，文本模型共享不受影响。


- **取消贯穿整个生命周期**：取消可能发生在未连接、读图、上传、`open` 未返回、Host 读策略/等待权限、provider 运行中或读取增量时。借用端在任一阶段取消都会向承载该 stream 的已认证连接发送且只发送一次 `model.share.close`；Host 若尚未启动 provider 则不会启动，已启动则尽快中止，并在 provider 实际退出后才释放并发额度。取消幂等，不会波及其他 stream 或设备。
- **准备过程响应取消**：读取与上传之间会检查取消信号，用户取消后不再继续处理剩余图片；发起 `open` 前也会再确认一次，不会让借出方启动已取消的调用。
- **附件登记响应取消**：`attach` 在等待 Host 读取策略期间若收到 `close`、权限回收或整机关闭，恢复后不会提交暂存图片；未开流的暂存仍按 60 秒空闲租约回收。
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
- **并发同步按单调代次收敛**：定时器、文件监听、手动刷新与 `onStale` 都会发起同步，它们的响应可能乱序返回。`BorrowerRuntime` 按 Host 维护单调 `hostEpochs`，过时或关闭后的响应直接丢弃并释放其独立持有的 transport，因此晚到的旧成功不会恢复已撤销的模型，晚到的旧失败也不会撤销刚更新的 provider。
- **一个设备只有一条连接**：借出端对同一设备只保留最新连接（新的到达会以 `CONNECTION_REPLACED` 关闭旧的），因此借用流、远程工具调用与目录/工作区浏览统一由 `ClientModeRuntime` 的连接池共享同一物理连接与拨号，任一业务退出不影响仍在使用的其他业务。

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

- **同一 Host 的连接所有权归 `ClientModeRuntime` 的连接池**：模型借用、远程工作区/目录和远程工具按 `hostId` 共享同一物理连接与正在进行的拨号，三方各持引用计数租约，任一业务释放不影响仍在使用的其他业务，避免同设备重拨触发 Host `CONNECTION_REPLACED`。借用使用独立的 `borrow` 租约，因为它在整个模型流期间持有连接，比一次性工具调用长得多；空闲回收与所有关闭决策都以租约是否仍被持有为准，漏判会让借用流在空闲超时后被误关。连接空闲 45 秒且无任何租约时回收。
- **借用侧的一切生命周期由 `BorrowerCoordinator` 拥有**：provider 注册、每个 Host 的 transport、同步定时器、store watcher，`BorrowerRuntime` 按 Host 单调同步代次提交目录并拒绝关闭后的晚到响应。`close()` 是唯一出口，服务器切换与插件卸载都只调它。
- **借出侧的每个 `ModelShareHost` 绑定一条已认证连接**：通过 `model-share.json` 监听、`hostControl` 回调与 `loader/volatile-update` 实时撤销已失去授权的流，连接关闭时通过 `closeAll()` 钩子清理未开流暂存、pending 打开与活动流并从 `modelShareHosts` 注销。图片经**插件级**共享的附件服务包装交付，不是每条连接一个——附件服务是单例，按连接安装会在每次重连时叠层且无法单独卸载；插件卸载时统一还原。

## 验证

```bash
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
cd packages/plugin
pnpm exec tsc -p tsconfig.json --noEmit
pnpm exec vitest run tests/model-share.test.ts tests/model-share-control.test.ts \
  tests/model-share-e2e.test.ts tests/model-share-catalog.test.ts \
  tests/model-share-cancellation.test.ts tests/model-share-locked-runtime.test.ts \
  tests/peer-slot-ownership.test.ts tests/client-connection-pool.test.ts tests/client-runtime.test.ts
cd ../..
node scripts/verify-dsh-plugin.mjs
```

Windows 上 `workspace-*`、`codex-domain`、`IdentityStore` 等文件存在与模型共享无关的既有失败（文件锁与路径语义），以 Linux CI 为准。
