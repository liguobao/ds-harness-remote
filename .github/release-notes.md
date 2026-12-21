# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

- **DSH Go 蜂巢（实验性）** · 在手机上把不同电脑的 DSH、Codex 和 ACP 成员拉进同一个群，群发消息、点名或转派任务。仅在互信设备间开启互通。
- **移动端会话** · Android 和 iOS 可选中多段回复追问、复制整轮正文、从指定消息分叉，支持外接键盘按 Enter 发送。运行 `/compact` 时仍可发送普通消息。
- **DS-Bot 与任务** · Host 默认允许已授权设备使用 DS-Bot，可在「第三方插件授权」中关闭。Android 和 iOS 的 Bot 单聊可逐条选择插话或排队，支持折叠队列、一键回到最新消息。聊天页显示模型重试进度，通知显示 Codex 子代理任务名。
- **移动端界面与文件** · 新增 Plum 配色、高对比度和触感反馈开关。工作区视频可在应用内播放，重播和保存时复用已下载的文件。Android 上翻长对话时更稳定，iOS 审批卡片不再随消息滚动。
- **鸿蒙** · 新增 DS-Bot 单聊和群聊，支持引用追问、拍照、Markdown 表格和轨迹搜索。普通会话可调整发送队列，失败消息可逐条重试或丢弃。
- **Codex 与 ACP** · 新增 GitHub Copilot CLI 文本对话。Antigravity 支持恢复和分叉会话。移动端 Codex 支持长截图和父子会话跳转，修复历史缺失和提问排在回复之后的问题。
- **桌面端与插件** · 恢复任务完成通知。Remote 设置可按插件授权 RPC 方法，查看蜂窝成员和调整本机权限。Windows 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。
- **配对与自部署** · 扫码配对时至少一端须已登记在部署者账号下。撤销后需重新扫码，不影响其他 Host。无界面 Host 可保留设备身份重新授权。
- **连接恢复** · Android 后台最多重连三次，iOS 回到前台时检查连接。两端重连后可重试读取历史和恢复订阅，不重发消息或审批。Host 和桌面端支持网关改派后自动更新地址。
- **独立 P2P SDK** · 同一局域网内的两台 Node.js 设备可用 `mode: 'lan'` 和相同的 `pairKey` 直连，无需信令服务器。

## English

- **DSH Go Hive (experimental)** · Group DSH, Codex and ACP agents from different computers on your phone. Broadcast, mention members or reassign tasks. Enable cross-device sharing only between trusted devices.
- **Mobile chats** · On Android and iOS, quote several passages, copy a full reply, fork from a message or press Enter on a hardware keyboard to send. Keep chatting during `/compact`.
- **DS-Bot and tasks** · Authorized devices can use DS-Bot by default. Turn it off under Third-party plugin access on the Host. In DS-Bot direct chats on Android and iOS, steer or queue each message, collapse the queue or jump to the latest reply. Chats show model retries. Notifications name Codex subagent tasks.
- **Mobile interface and files** · Added Plum, high contrast, a haptics switch and in-app video playback. Replay or save videos without downloading them again. Android better preserves your place in long chats. On iOS, approval cards stay put as messages scroll.
- **HarmonyOS** · Added DS-Bot direct and group chats, quoted replies, camera capture, Markdown tables and activity search. Manage queued messages and retry or discard individual failures in regular chats.
- **Codex and ACP** · Chat with GitHub Copilot CLI and resume or fork Antigravity sessions. Mobile Codex supports long screenshots and switching between parent and subagent sessions. Fixed missing history and questions appearing below replies.
- **Desktop and plugins** · Task notifications are back. Grant RPC access by plugin, view Hive members and manage local permissions in Remote settings. On Windows, native Codex installed via npm no longer opens a terminal window.
- **Pairing and self-hosting** · QR pairing requires one or both devices to be registered to the operator’s account. Pair again after revocation without interrupting other Hosts. Reauthorize a headless Host without changing its identity.
- **Connection recovery** · Android retries up to three times in the background. iOS checks the connection on return. Both retry history and subscriptions without resending messages or approvals. Hosts and desktop clients refresh gateway addresses after redirects.
- **Standalone P2P SDK** · Two Node.js peers on the same LAN can connect using `mode: 'lan'` and a shared `pairKey` without a signaling server.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级前停止所有 Harness 进程并备份配置与凭据。TUI 从 0.6.11 或更早版本升级时，先移除旧版 `ds-harness-remote-tui` 再安装。鸿蒙 HAP 须沿用原签名，旧草稿不会自动恢复，请提前保存。

Upgrade the client and Host together. Stop all Harness processes and back up profiles and credentials first. For TUI 0.6.11 or earlier, remove `ds-harness-remote-tui` before reinstalling. On HarmonyOS, keep the original signing certificate and save old drafts first. They won’t restore automatically.

## 鸣谢 / Acknowledgments

感谢每一位提交代码、完善文档、审阅 PR、报告问题和参与测试的贡献者。特别感谢 @dreamfarer-space 审阅其他贡献者的 50 个 PR，也感谢 @margorita114514 为 6 个 PR 提供审阅意见。

Thank you to everyone who contributed code or documentation, reviewed pull requests, reported issues or tested this release. Special thanks to @dreamfarer-space for reviewing 50 pull requests from fellow contributors and to @margorita114514 for reviewing six.

- **移动端与 Agent / Mobile and agents** · @gcnyin (#1040, #1053, #1055, #1077, #1086)、@dreamfarer-space (#969, #1004)、@zzalancelot (#1049, #1051, #1052)、@canghai666x (#1028)
- **鸿蒙、蜂巢与配对 / HarmonyOS, Hive and pairing** · @lzl19900514 (#1083)、@chengxuyuanXie (#1013, #1071, #1072, #1073, #1096)、@ccch1mneyyy (#1091)、@Chsw-CC (#961)、@liguobao (#1057, #1085, #1088, #1097, #1101, #1103)
- **Host、模型共享与连接 / Hosts, model sharing and connectivity** · @karlmoriaty (#1060, #1068, #1069)、@luojiyin1987 (#1027, #1062, #1093)、@ashishdhillon (#1056)、@gongfpp (#995, #1075)、@yuxuan-fan (#1000)
- **浏览器、打包与文档 / Browser, packaging and docs** · @smmisha (#1011)、@YZz-S (#1063)、@exfps (#976)
- **移动端与无障碍反馈 / Mobile and accessibility reports** · @HUSTHKX (#832)、@myshzzx (#977)、@henry-hugo-zane (#1036)、@gcnyin (#959, #966, #985, #1002)
- **网络与连接反馈 / Connectivity reports** · @JunKoProject (#965)、@didyhu (#993)、@YuanFen666 (#826)、@Cavalier0410 (#1066)、@BD1CKD (#1076, #1084)、@tonylyu66 (#1105)
- **Host 与工具反馈 / Host and tooling reports** · @hairyf (#989)、@swimmwatch (#1023)、@reflux-mow (#1024)、@Jetsly (#1043)、@VinciBeans (#1044)、@Minervaowl7 (#1064)、@Starsky16 (#1065)、@karlmoriaty (#1074)、@ZZFFLL (#1100)
- **Agent 与模型共享反馈 / Agent and model sharing reports** · @frankming123 (#1018)、@sharkisyou (#1025, #1026)、@gcnyin (#1038, #996)
