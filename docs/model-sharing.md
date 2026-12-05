# 跨端模型借出 / 借用（model-sharing）

在 [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 既有的 Noise 加密通道上，增加「A 端借出模型、B 端借用模型」的能力。

两端都装上本插件后：

- **A 端**配置「我允许谁使用我的哪些模型」，请求由 A 端本地代发，使用 A 端已配好的 provider 与凭据。
- **B 端**配置「我要借用哪台设备的哪些模型」，借到的模型出现在 DSH 模型选择器中，**provider 显示名为 A 的设备名**（沿用 Remote 插件已有的设备名），其下列出具体模型。
- **B 端拿不到 A 的任何凭据**；每一次调用消耗的是 A 端账号的额度。

这是本仓库相对上游的**唯一功能增量**。上游其余能力未做改动。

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

关闭共享或撤销授权时，已经在跑的流**会被主动中止**而不是放任跑完：操作者刚表示本机不应再被远程使用，继续替对方消耗模型与之矛盾。借用方看到的是正常的 `cancelled` 结束（不是挂起），Host 的并发额度同时释放，因此之后重新开启不会被卡住。

移除单个模型只影响使用它的调用，不会打断仍在共享的模型上的回复。设置页、CLI 与手改 JSON 文件走同一个入口（`ModelShareHost.applyPolicy`），三者的撤销行为一致。

**临时失败与真实撤销要区分开。** 借出方某个 provider 的模型目录读不出来时，`model.share.list` 会带上 `incomplete: true`。借用方据此知道"这次没看到全部模型"不等于"对方不再共享"，于是保留现有 provider 和承载回复的连接，等下一轮同步重试；只有收到确定性的空目录才撤销。改设备显示名同理，只更新名称、复用同一条连接。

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

## 安全边界

1. **凭据不出 A 端**：RPC 参数只有 `modelId` 与消息内容，没有任何 A 端 provider 配置、endpoint 或密钥。
2. **A 端二次校验**：B 端传来的 `modelId` 在 A 端 `open` 入口重新对照共享集合与「允许被控」开关校验。B 端的模型列表只是 UI 过滤，不构成授权。
3. **设备身份不可伪造**：`ModelShareHost` 在构造时绑定当前连接已认证的 `peerDeviceId`，RPC 参数无法指定别的身份；能否使用还取决于本机的「允许被控」开关。
4. **并发限流**：超过 `maxConcurrent` 返回 `RATE_LIMITED`。
5. **日志红线**：沿用上游约定，只记 `(deviceId, provider, model, 时长)`，不记 prompt 内容。
6. **流缓冲上限**：每条流最多缓存 512 KiB 或 512 个增量；借用方未及时读取导致超限时，借出方取消该调用并返回错误。
7. **错误提示**：借出方只发送安全的错误分类；借用方据此说明凭据、额度、限流或其他可识别的问题，不展示 provider 原始错误。

## 代码位置

功能逻辑全部集中在独立目录：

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
