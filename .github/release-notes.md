# v0.6.10

Android versionCode **78** · iOS buildNumber floor **78** · HarmonyOS versionCode **1000229**

## 中文

- **跨设备模型共享** · 在 Remote 插件详情页开启「模型共享」，选择要共享的模型并设置显示名称。另一台已通过 Remote 鉴权的设备开启借用后，可在模型选择器的「Remote Host」下使用这些模型。请求由共享设备发出，使用其账号额度，模型服务商凭据保留在共享设备上。 [使用说明](https://github.com/liguobao/ds-harness-remote/blob/v0.6.10/docs/model-sharing.md)
- **ACP 修复** · 修复了空闲会话过多后无法继续创建会话、工具调用历史丢失名称和参数的问题。连接短暂中断时，待处理审批会保留一段时间，后端重启后会回到原工作区。移动端的 Antigravity 流式输出减少了刷新次数，并会显示后端返回的错误。
- **代码重构** · 拆分了 Host RPC 路由、Codex 后端处理器，以及移动端导航、收件箱、消息发送和 DS-Bot 设置等模块，方便后续独立维护和测试。
- **移动端与兼容性** · Android 可从系统分享菜单将内容发到对话输入框，iPad 宽屏优化了侧栏和双栏设置。鸿蒙可选择自动、优先 TURN 或仅服务器中继。Host 支持 DeepSeek Harness 0.2.3-alpha.4。

## English

- **Cross-device model sharing** · Turn on model sharing in the Remote plugin settings, choose which models to share, and set their display names. Another authenticated Remote device can enable borrowing and use the shared models under **Remote Host** in the model picker. Requests run on the sharing device and use its account quota. Provider credentials stay on that device. [Setup guide](https://github.com/liguobao/ds-harness-remote/blob/v0.6.10/docs/model-sharing.md)
- **ACP fixes** · Fixed idle sessions blocking new sessions and tool-call history losing names and arguments. Pending approvals get a grace period after a brief disconnect, and backend restarts return to the original workspace. Antigravity streaming on mobile batches updates and surfaces backend errors.
- **Refactoring** · Split Host RPC routing, Codex backend handlers, and mobile navigation, inbox, message dispatch, and DS-Bot settings into smaller modules that are easier to maintain and test independently.
- **Mobile and compatibility** · Android can send content from the system share sheet to the chat composer. The iPad sidebar and two-pane settings make better use of wide screens. HarmonyOS offers automatic, TURN-first, and server-relay-only connection modes. The Host supports DeepSeek Harness 0.2.3-alpha.4.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Sign the HarmonyOS HAP with the original certificate to update an existing installation.

## 贡献者 / Contributors

感谢每一位提交代码、审阅 PR、报告问题和参与测试的贡献者。Thanks to everyone who submitted code, reviewed PRs, reported issues, or helped test this release.

- **重构 / Refactoring** · 特别感谢 @dreamfarer-space 持续拆分 Host、Codex 和移动端模块，以及 @Aa728848 清理重复实现和闲置代码。 Thanks to @dreamfarer-space for the Host, Codex, and mobile refactors, and to @Aa728848 for removing duplication and unused code. [#886](https://github.com/liguobao/ds-harness-remote/pull/886) · [#889](https://github.com/liguobao/ds-harness-remote/pull/889) · [#892](https://github.com/liguobao/ds-harness-remote/pull/892) · [#860](https://github.com/liguobao/ds-harness-remote/pull/860)
- **模型共享 / Model sharing** · 特别感谢 @musdrop 实现跨设备模型共享，@liguobao 补充独立的共享开关和设置。 Thanks to @musdrop for implementing cross-device model sharing and @liguobao for adding independent sharing controls. [#788](https://github.com/liguobao/ds-harness-remote/pull/788) · [#876](https://github.com/liguobao/ds-harness-remote/pull/876)
- **ACP 修复 / ACP fixes** · 特别感谢 @gcnyin 修复会话生命周期、重连审批、工具调用历史和移动端流式交互问题。 Thanks to @gcnyin for fixing session lifecycle, approvals across reconnects, tool-call history, and mobile streaming. [#765](https://github.com/liguobao/ds-harness-remote/pull/765) · [#787](https://github.com/liguobao/ds-harness-remote/pull/787) · [#874](https://github.com/liguobao/ds-harness-remote/pull/874) · [#877](https://github.com/liguobao/ds-harness-remote/pull/877)

也感谢 / Thanks also to @canghai666x, @DaveBoy, @gongfpp, @HUSTHKX, @luojiyin1987, @sailtrack410, @vccddd, @yufeng-liang, and @zzalancelot.
