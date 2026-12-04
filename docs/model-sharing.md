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
- UI 里借出方按「规则」配置：**一条规则 = 一组跨 provider 的模型 + 一组允许的设备**，规则可再次编辑。CLI 的 `host-grant` 是简化入口，只生成一条规则。
- 借用到本地的模型在选择器里显示为 `来源 provider / 模型名`（如 `workbuddy / Hy4 Flash`），以区分跨 provider 的同名模型。

## 配置项

策略存放在 `$DSH_HOME/ds-harness-remote/model-share.json`（与 Remote 身份目录同级），结构：

```jsonc
{
  "version": 1,
  "host": {                       // A 端：借出策略
    "enabled": true,              // 总开关
    "allowedDevices": [],         // 空 = 任何已授权 peer；非空 = 仅这些 deviceId
    "rules": [                        // 一条规则 = 一组模型 + 一组设备
      {
        "models": ["workbuddy-global::*", "anthropic::claude-sonnet-4-5"],  // ::* = 该 provider 全部
        "devices": []                 // 空 = 所有已授权设备
      }
    ],
    "maxConcurrent": 2            // 全局并发上限，1..16
  },
  "borrower": {                   // B 端：借用策略
    "sources": {
      "<hostDeviceId>": {
        "enabled": true,
        "models": [],             // 空 = 借该 Host 借出的全部；非空 = 只借这些
        "hostName": "A 的机器名"   // 离线时也保留显示名
      }
    }
  }
}
```

`host.enabled` 是借出总开关（CLI `host-enable` 控制，UI 中移除，由是否配置规则决定）。`cordis.patch.yml` 里的 `modelShare.enabled` 可整体关掉这项能力。文件变化会被监听并自动重载，改完不需要重启。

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
| `model.share.list` | B → A | 返回 A 借给该设备的模型目录 |
| `model.share.open` | B → A | 开始一次流式推理 |
| `model.share.chunk` | B → A | 长轮询拉取增量 chunk |
| `model.share.close` | B → A | 取消并释放 |

## 安全边界

1. **凭据不出 A 端**：RPC 参数只有 `modelId` 与消息内容，没有任何 A 端 provider 配置、endpoint 或密钥。
2. **A 端二次校验**：B 端传来的 `modelId` 在 A 端 `open` 入口重新对照 grant 校验。B 端的模型列表只是 UI 过滤，不构成授权。
3. **设备身份不可伪造**：`ModelShareHost` 在构造时绑定当前连接已认证的 `peerDeviceId`，RPC 参数无法指定别的身份。
4. **并发限流**：超过 `maxConcurrent` 返回 `RATE_LIMITED`。
5. **日志红线**：沿用上游约定，只记 `(deviceId, provider, model, 时长)`，不记 prompt 内容。
6. **流缓冲上限**：每条流最多缓存 512 KiB 或 512 个增量；借用方未及时读取导致超限时，借出方取消该调用并返回错误。
7. **错误提示**：借出方只发送安全的错误分类；借用方据此说明凭据、额度、限流或其他可识别的问题，不展示 provider 原始错误。

## 代码位置

功能逻辑全部集中在独立目录，上游文件只做最小接线：

```text
packages/plugin/src/model-share/
  protocol.ts        RPC 方法名、capability、zod schema
  settings-store.ts  策略持久化（原子写 + 文件监听热重载）
  host.ts            A 端：白名单校验 + 代发推理
  adapter.ts         B 端：LlmAdapter 实现
  borrower.ts        B 端：provider 注册/撤销
  failures.ts        借用失败的分类与提示
  policy.ts          CLI 命令背后的策略操作
  index.ts           统一导出
```

对上游文件的改动全部带 `// [model-sharing] BEGIN/END` 标记，并集中维护在一份文档中。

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
