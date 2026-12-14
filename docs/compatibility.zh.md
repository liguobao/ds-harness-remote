# 版本兼容

## 当前基线

| 组件 | 范围 |
| --- | --- |
| Remote | 见[源码版本](../package.json)、[Android versionCode](../apps/android/app.json) 与 [iOS buildNumber](../apps/ios/app.json) |
| Harness 开发基线 | 0.3.0-rc.2（Host / API / Gateway / Client UI / TUI），Cordis 4.2.0，Schemastery 3.20.0，Node.js `^24.22.3 || >=26.13.1` |
| Harness 0.3+ | 0.3 及后续版本沿用官方 Typert / Session V3 路径，并在连接时校验 Gateway 能力；已验证 0.3.0-rc.2 的官方 Gateway、Session V3、Client UI 类型与 Cordis 4.2.0 运行时。独立 TUI 组合包（`packages/tui`、`packages/tui-plugin`）已同步升级到 0.3.0-rc.2 依赖并完成离线打包校验，真实 dsh-TUI 联调仍以历史 0.2.2-rc.1 记录为准 |
| 旧 Harness | 保留 0.2.2 RC、0.2.1-rc.5、0.2.0-rc.2 / rc.1 的官方 Typert / Session V3 路径 |
| peer range | 接纳 0.2.1 / 0.2.2 / 0.2.3 与 0.3.0-alpha.1 及后续版本（无 DSH 版本上限）；范围接纳不等于每个版本均有运行时验收 |
| TUI | 同版本独立 `ds-harness-remote-tui` 组合包（依赖已升级至 0.3.0-rc.2）；已验证 dsh-TUI 0.20.1 + Harness 0.2.2-rc.1 的 Android 核心 Relay 链路 |
| DS-Bot | 固定路由对齐 0.4.6（含 <0.4.6 旧版兼容端点）；0.4.5+ 主机的后台任务端点返回 `bot/unsupported`；覆盖命名接口不代表所有接口均完成手机端到端验证 |

Harness 0.3.0-rc.2 的 Web 和 Desktop 使用 React 19，Remote 复用 Harness 提供的 React 和插槽注册表。上表的跨设备 Relay 验收仍以 0.2.2-rc.1 的历史记录为准。

## 0.3.0-rc.2 变更评估

- DSH 0.3.0-rc.2 的变更集中在将 Computer Use 提升为内置项（`plugins.item.control`、`pluginNavigation.openItem`）、放宽已废弃的 `agent-loop.agents` 配置校验及活动面板折叠预算修复；Remote 未引用 rewind 或 CUA，CUA/app-cast 不进入本轮远程访问支持范围。
- Cordis 4.2.0 与 Schemastery 3.20.0 保持不变；官方 Gateway 仍按连接能力发现授权，不因版本号匹配而放行。
- DSH 内置的 `remote-connection` / Device Hub 面向同一 Host 的浏览器登录与设备管理，和本项目基于账户、Noise 与 WebRTC 的跨网络 P2P 设备模型不同。本轮不合并两套设备身份，避免远程退登、归属和凭据语义混淆。
- 0.3.0-rc.2 已发布全部 Client UI 包以及此前缺席的四个 TUI 会话辅助包（`dsh-session-stats`、`dsh-session-turn-outline`、`dsh-session-log-export`、`dsh-workspace-changes`），因此 Web/Desktop Host 插件与 TUI 组合包均已统一至 0.3.0-rc.2 基线。

上传钩子在尚未探测到远程模式时遇到状态路由返回 HTTP 404 或 405，会将原请求交还本地上传实现。探测到远程模式后，control 失败会中止上传，直到明确切回本地模式。已发起的远程上传不会在本地重放。

TUI profile 只启用一个 Remote Host entry，授权使用 `ds-harness-remote` CLI。完整安装方式见[组合包说明](../packages/tui/README.md)。

## 运行时版本识别

Host 从已安装的 `@deepseek-ai/dsh` 元包读取 Harness 版本。bundle 或 patch 形态的发行版会把 `@deepseek-ai/dsh-*` 各包锁在同一版本却不带这个元包，此时 Host 改用同版本的 `dsh-app-boot` 清单——DSH 自身的 `getDshRuntimeVersion()` 读的也是它。Host 自身所在的安装位置永远先于其他位置查询，因此留在全局 npm 目录里的元包不会用来描述当前运行的 Host。两个清单都无法从 Host 进程到达时，用 `DSH_REMOTE_HARNESS_VERSION` 指定已安装的 DSH 版本。无法确认版本时，具备 Typert carrier 的 Host 按旧 Session v1 声明。Session V3 Desktop 兼容旧 Typert Host；反向组合（旧 Desktop 连接 V3 Host）会返回 `HARNESS_VERSION_INCOMPATIBLE`。

## Harness carrier 与附件

Host、随包 Remote Client 和 Android 只使用官方 Typert carrier。缺少 capability discovery 或仅提供早期 ApiProxy 的 Host 会被拒绝；不恢复 `sessions.*`、`session.send`、`permissions.respond` 或 `sync.from` 自定义业务协议。

- Harness 0.2.3-alpha.4 将模型目录和默认模型初始化移到 `models`，文件关联查询移到 `desktopFiles`。Remote 延用原有连接端点，与旧 Host、旧移动端和虚拟会话后端兼容。Host 根据本机 Harness 版本选择一个默认模型初始化端点，只发送一次。
- Harness 0.2.2 的图片附件请求使用完整 `ImageAttachmentRef`；Android 保留字节数与尺寸。Host 桥对旧 Harness 降级为 attachmentId；旧客户端不能为新 Host 补齐引用时，由官方 Gateway 明确拒绝。
- `session/control` 内存投影同时携带旧 key/value 与新 changes；虚拟 `session/page` 提供 cursor，并接受 `session/events`。
- DSH Desktop 0.2.2-rc.5 的 `terminal/watch` 只返回当前设备拥有的会话终端。`workspaceFiles/search` 由原生 Harness 在经过验证的会话工作区内执行。Office 文档预览同时支持 `officeKit/generation|render`（DSH ≥ 0.2.2-rc.2）与旧版 `officeToPdf/generation|render`。
- 本地 carrier 使用存活的官方 owner Peer；缺少 Peer 或事件服务的组合必须明确失败。独立 TUI 包负责装配官方 Remote API。
- `workspaceTypes.available` 与协商 capability 均成立才开放对应后端。命令可发现、开关开启或版本范围匹配不表示后端已登录或就绪。

## CodeX、ACP 与平台

CodeX 使用独立 App Server 数据面；Cursor、AGY、Pi、OpenCode、Claude、Hermes、Kimi 使用 ACP gateway。会话目录、模型、工具和历史能力取决于实际 CLI。安装条件见[接入指南](acp-remote.md)，不按 CLI 名称推断协议，也不把失败后端替换成其他后端。

OpenCode v1 的原生归档依赖受认证的私有 HTTP API；纯 stdio / v2 构建没有该 API 时返回不可用，不能以删除代替归档。详见[归档设计](acp-remote.md#opencode-与原生归档)。

凭据刷新锁支持 Linux 单机本地 ext4/XFS；NFS、SMB、跨主机共享目录不在支持范围。Windows Host 锁恢复、iOS 真机、全部后端/审批流程和长期网络稳定性仍有待办，见 [TODO](TODO.md)。升级或降级前停止全部 Harness 进程，迁移与 0.6.3 降级步骤见[接入指南](plugin-integration.md)。

TUI 核心验证覆盖会话发现、双向消息、历史、文件预览/上传、终端和 App 重启恢复；不扩展为全部 TUI 命令、真实审批或其他版本组合的兼容承诺。
