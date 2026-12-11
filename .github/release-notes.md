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

特别感谢以下 PR 作者为重构、跨设备模型共享和 ACP 修复所做的工作。 Special thanks to the PR authors behind the refactors, cross-device model sharing, and ACP fixes.

| PR 作者 / Author | 贡献 / Contribution | PR |
| --- | --- | --- |
| [@dreamfarer-space](https://github.com/dreamfarer-space) | Host 控制与 RPC 路由、协议、Codex 处理器 / Host control and RPC routing, protocol, and Codex handlers | [#847](https://github.com/liguobao/ds-harness-remote/pull/847) · [#849](https://github.com/liguobao/ds-harness-remote/pull/849) · [#868](https://github.com/liguobao/ds-harness-remote/pull/868) · [#886](https://github.com/liguobao/ds-harness-remote/pull/886) · [#889](https://github.com/liguobao/ds-harness-remote/pull/889) |
| [@dreamfarer-space](https://github.com/dreamfarer-space) | 移动端导航、收件箱、DS-Bot、工作区、消息发送与自动化等模块拆分 / Mobile navigation, inbox, DS-Bot, workspace, message dispatch, and automation refactors | [#866](https://github.com/liguobao/ds-harness-remote/pull/866) · [#867](https://github.com/liguobao/ds-harness-remote/pull/867) · [#869](https://github.com/liguobao/ds-harness-remote/pull/869) · [#870](https://github.com/liguobao/ds-harness-remote/pull/870) · [#881](https://github.com/liguobao/ds-harness-remote/pull/881) · [#882](https://github.com/liguobao/ds-harness-remote/pull/882) · [#883](https://github.com/liguobao/ds-harness-remote/pull/883) · [#885](https://github.com/liguobao/ds-harness-remote/pull/885) · [#887](https://github.com/liguobao/ds-harness-remote/pull/887) · [#890](https://github.com/liguobao/ds-harness-remote/pull/890) · [#891](https://github.com/liguobao/ds-harness-remote/pull/891) · [#892](https://github.com/liguobao/ds-harness-remote/pull/892) · [#893](https://github.com/liguobao/ds-harness-remote/pull/893) · [#894](https://github.com/liguobao/ds-harness-remote/pull/894) |
| [@dreamfarer-space](https://github.com/dreamfarer-space) | 移除未使用模块 / Removed unused modules | [#888](https://github.com/liguobao/ds-harness-remote/pull/888) |
| [@Aa728848](https://github.com/Aa728848) | 清理闲置代码、重复界面和多余翻译 / Removed unused code, duplicate UI, and unused translations | [#860](https://github.com/liguobao/ds-harness-remote/pull/860) |
| [@gcnyin](https://github.com/gcnyin) | 合并移动端中性色板 / Consolidated mobile neutral palettes | [#751](https://github.com/liguobao/ds-harness-remote/pull/751) |
| [@musdrop](https://github.com/musdrop) | 实现跨设备模型共享 / Implemented cross-device model sharing | [#788](https://github.com/liguobao/ds-harness-remote/pull/788) |
| [@liguobao](https://github.com/liguobao) | 增加独立的模型共享开关和设置 / Added independent model-sharing controls | [#876](https://github.com/liguobao/ds-harness-remote/pull/876) |
| [@yufeng-liang](https://github.com/yufeng-liang) | 适配 DSH 0.2.3 模型目录接口 / Added support for DSH 0.2.3 model catalog endpoints | [#852](https://github.com/liguobao/ds-harness-remote/pull/852) |
| [@gcnyin](https://github.com/gcnyin) | 修复 ACP 会话上限、工具调用历史、移动端流式交互及断线审批 / Fixed ACP session limits, tool-call history, mobile streaming, and approvals after disconnects | [#765](https://github.com/liguobao/ds-harness-remote/pull/765) · [#787](https://github.com/liguobao/ds-harness-remote/pull/787) · [#874](https://github.com/liguobao/ds-harness-remote/pull/874) · [#877](https://github.com/liguobao/ds-harness-remote/pull/877) |
| [@vccddd](https://github.com/vccddd) | 优化 Codex 和 ACP 启动探测 / Improved Codex and ACP startup probes | [#821](https://github.com/liguobao/ds-harness-remote/pull/821) |
| [@dreamfarer-space](https://github.com/dreamfarer-space) | 增量更新 ACP 会话缓存 / Added incremental ACP session cache updates | [#840](https://github.com/liguobao/ds-harness-remote/pull/840) |

也感谢 / Thanks also to @canghai666x, @DaveBoy, @gongfpp, @HUSTHKX, @luojiyin1987, @sailtrack410, and @zzalancelot.
