# ds-harness-remote-tui

DeepSeek Harness TUI 的独立 Remote Host 组合包，复用同版本 `ds-harness-remote` 的认证、加密传输和 Host runtime，并装配官方 Remote API。

在 TUI profile 的插件管理中安装 `ds-harness-remote-tui`。使用 `ds-harness-remote` CLI 登录和查看状态；命令用法见 `ds-harness-remote --help`。需要 Node.js `^24.22.3 || >=26.13.1`。

组合包从当前 DSH 安装目录加载官方 Host API。DSH 安装必须包含这些模块。组合包不安装固定版本的官方模块。若 DSH 缺少模块，先修复 DSH 安装，再启动 TUI profile。

同一 profile 仅启用一个 Remote Host entry；不要同时启用 Desktop Remote entry，也不要让多个进程共用同一设备身份。首次启动会检查官方 Remote event source，缺失时拒绝启动。

本包随仓库 `v*` release 与主包保持相同版本并发布 npm。已在 haru 的真实 dsh-TUI 0.20.1 / Harness 0.2.2-rc.1 与 Android 0.6.5 (72) 间完成核心链路验收，兼容范围见[版本说明](../../docs/compatibility.zh.md)。

## npm 自动发布配置

首次发布需要 npm 包所有者的发布权限。为本包配置 Trusted Publisher：选择本仓库的 GitHub owner/repository，workflow 文件名为 `release.yml`（不填路径）。此配置独立于主包，需要单独设置；没有该配置时 CI 的 OIDC 发布会失败。后续更新版本时，同时更新本包 version 与 `dependencies.ds-harness-remote` 的 workspace 版本。
