# v0.6.10

Android versionCode **78** · iOS buildNumber floor **78** · HarmonyOS versionCode **1000229**

## 中文

- **跨设备模型共享** · 在 Remote 插件详情页选择要共享的模型和显示名称。另一台已通过 Remote 鉴权的设备开启借用后，可在模型选择器的「Remote Host」下使用这些模型。请求由共享设备发出并使用其账号额度，模型服务商凭据留在共享设备上。 [使用说明](https://github.com/liguobao/ds-harness-remote/blob/v0.6.10/docs/model-sharing.md)
- **按轮审查代码变更** · 在移动端查看某一轮对话产生的 Git Diff，也可以切回整个工作区的变更。支持选中代码行、跨文件保存批注草稿，再一次性提交审查意见。
- **Codex、Kimi Code 与 DS-Bot** · Host 和移动端支持 Codex Goals。缺少 Kimi Code CLI 时，Host 可通过 npm 安装。DS-Bot 适配 v0.4.6 的接口，支持排队消息引导和委派状态，并修复收件箱重复事项及运行状态更新。
- **ACP 会话与审批** · 空闲会话会被回收，避免达到上限后无法继续使用。修复了已关闭的流仍占用会话、短暂断线后待处理审批丢失、后端重启后选错工作区，以及 Pi 等后端的工具调用历史丢失名称和参数的问题。Antigravity 在移动端合并流式更新并显示后端错误。
- **工作区与文件** · 工作区目录和会话树加载更快，已归档的 Harness 会话按需加载。修复 ACP 和 Codex 的工作区文本预览分页，支持流式下载大文件，并修复了 Full Access 会话内合法下载被拒绝的问题。
- **移动端对话与界面** · Android 可从系统分享菜单将内容送入对话输入框。全屏图片支持双指缩放、平移和长按保存。聊天与文件预览支持原生文本选择和完整内容复制。移动端会话详情新增 Token 用量和上下文窗口信息，iPad 宽屏优化了侧栏和双栏设置。修复了长文本删除时的输入框抖动和文本闪回、聊天滚动闪烁，以及待答卡片难以提交的问题。
- **连接与 Host 兼容性** · 改进多 Host 并行连接、WebRTC 直连回落和错误诊断。原生 WebRTC 默认在独立子进程中运行，解决了插件热更新时的崩溃。鸿蒙可选择自动、优先 TURN 或仅服务器中继。修复令牌被吊销后重新配对丢失新凭据的问题。Host 支持 DeepSeek Harness 0.2.3-alpha.4 和 0.3 系列运行时。修复远程 `/compact` 被中继层 60 秒超时提前中断的问题。
- **Remote Tools 与 DSH Web** · 设置页显示 Remote Tools 数量和字符开销，关闭 Remote Tools 后会从 @ 候选中移除远程主机。DSH Web 可打开 Host 授权的 Web 服务，并修复了移动端页面顶部的重复留白。
- **性能与重构** · 拆分 Host RPC、Codex 后端处理器和移动端导航、收件箱、消息发送、DS-Bot 设置等模块。优化 ACP 会话缓存、Antigravity 历史读取和流式 Markdown 渲染，并补充架构契约与打包校验。

## English

- **Cross-device model sharing** · Choose which models to share and set their display names in the Remote plugin settings. Another authenticated Remote device can enable borrowing and find the models under **Remote Host** in the model picker. Requests use the sharing device’s account quota, and provider credentials stay on that device. [Setup guide](https://github.com/liguobao/ds-harness-remote/blob/v0.6.10/docs/model-sharing.md)
- **Review changes by turn** · View the Git diff for a single conversation turn or switch to the full workspace diff. Select code lines, draft comments across files, and submit the review together.
- **Codex, Kimi Code, and DS-Bot** · Codex Goals are supported on the Host and mobile clients. The Host can install the Kimi Code CLI through npm when it is missing. DS-Bot supports the v0.4.6 endpoints, queued-message steering, and delegation status, with fixes for duplicate inbox items and live-state updates.
- **ACP sessions and approvals** · Idle sessions are reclaimed so reaching the session limit no longer prevents further work. Fixes cover closed streams retaining ownership, approvals lost after brief disconnects, backend restarts opening the wrong workspace, and tool-call history losing names and arguments. On mobile, Antigravity batches streaming updates and shows backend errors.
- **Workspaces and files** · Workspace directories and session trees load faster, and archived Harness sessions load on demand. ACP and Codex text preview pagination has been fixed. Large downloads can stream, and authorized downloads now respect Full Access sessions.
- **Mobile chat and layout** · Android can send content from the system share sheet to the chat composer. Full-screen images support pinch-to-zoom, pan, and long-press saving. Chat and file previews support native text selection and copying full content. Session details show token usage and context-window information, and the iPad sidebar and two-pane settings make better use of wide screens. Fixes cover long-text deletion glitches, chat scroll flicker, and difficulty submitting answers.
- **Connections and Host compatibility** · Improved parallel connections across Hosts, WebRTC fallback, and diagnostics. Native WebRTC runs in a separate process by default to fix crashes during plugin hot updates. HarmonyOS offers automatic, TURN-first, and server-relay-only modes. Re-pairing after token revocation now keeps the new credentials. The Host supports DeepSeek Harness 0.2.3-alpha.4 and 0.3 runtimes. Remote `/compact` is no longer interrupted by the relay layer’s 60-second timeout.
- **Remote Tools and DSH Web** · Settings show the Remote Tools count and character cost. Disabling Remote Tools removes remote Hosts from @ suggestions. DSH Web can open authorized Host web services, and the extra top inset on mobile has been fixed.
- **Performance and refactoring** · Split Host RPC, Codex handlers, and mobile navigation, inbox, message dispatch, and DS-Bot settings into smaller modules. Improved ACP session caching, Antigravity history reads, and streaming Markdown rendering. Added architecture and packaging checks.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Sign the HarmonyOS HAP with the original certificate to update an existing installation.

## 鸣谢 / Acknowledgments

感谢每一位提交代码、审阅 PR、报告问题和参与测试的贡献者。 Thanks to everyone who contributed code, reviewed PRs, reported issues, or helped test this release.

- 感谢 @dreamfarer-space 重构 Host、Codex 和移动端模块，实现按轮查看 Diff 和行级审查，并优化工作区目录与连接池。 Thanks for refactoring the Host, Codex, and mobile code, building per-turn diffs and line-level reviews, and improving directory listing and connection pooling.
- 感谢 @musdrop 实现跨设备模型共享。 Thanks for building cross-device model sharing.
- 感谢 @liguobao 补齐独立模型共享设置，接入 Codex Goals，并支持安装 Kimi Code CLI。 Thanks for adding model-sharing controls, integrating Codex Goals, and supporting Kimi Code CLI installation.
- 感谢 @yufeng-liang 适配 DeepSeek Harness 0.2.3 的模型目录接口。 Thanks for updating model catalog support for DeepSeek Harness 0.2.3.
- 感谢 @gcnyin 修复 ACP 会话、断线审批、工具调用历史和 Antigravity 流式交互，也为移动端增加了 Token 用量和图片浏览功能。 Thanks for fixing ACP session recovery, approvals, tool-call history, and Antigravity streaming, and for adding mobile token usage and image controls.
- 感谢 @vccddd 修复令牌吊销后的重新配对和原生 WebRTC 热更新崩溃，支持按需加载归档会话，并优化 Codex 和 ACP 启动探测。 Thanks for fixing re-pairing and native WebRTC reload crashes, adding on-demand archive loading, and improving Codex and ACP startup probes.
- 感谢 @luojiyin1987 优化 Antigravity 历史读取和 WebRTC 回落诊断，并修复安装器的配置与注册流程。 Thanks for improving Antigravity history reads and WebRTC diagnostics, and fixing installer setup and registration.
- 感谢 @zzalancelot 实现 Android 系统分享到对话输入框。 Thanks for bringing Android system shares into the chat composer.
- 感谢 @canghai666x 优化 iPad 宽屏侧栏和双栏设置。 Thanks for improving the iPad sidebar and two-pane settings.
- 感谢 @DaveBoy 增加鸿蒙连接模式选择，也感谢 @gongfpp 修复鸿蒙直连回落等待。 Thanks to @DaveBoy for adding HarmonyOS connection modes and @gongfpp for fixing fallback timing.
- 感谢 @HUSTHKX 修复移动端待答卡片难以提交的问题，也感谢 @sailtrack410 改进 Android 检测到挂起后的连接探测。 Thanks to @HUSTHKX for fixing mobile answer submission and @sailtrack410 for improving Android connection probes after a suspend is detected.
- 感谢 @Aa728848 清理闲置代码、重复界面和无用翻译。 Thanks for removing unused code, duplicate UI, and obsolete translations.
