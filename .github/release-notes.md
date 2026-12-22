# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

- **DSH Go 蜂巢（实验性）** · 在互信电脑的 Remote 设置中开启「蜂窝模式」，即可在手机上把不同电脑的 DSH、Codex 和 ACP 成员拉进同一个群，群发消息、点名或转派任务。
- **移动端会话** · Android 和 iOS 支持选中多段回复追问、复制整轮正文、从指定消息分叉，以及外接键盘按 Enter 发送。运行 `/compact` 时仍可发送普通消息。
- **历史与工具调用** · 开启「会话精简模式」并重新打开会话后，支持此功能的 Host 会隐藏历史中成功的普通工具调用，保留正文、错误和交付文件。实时过程照常显示。
- **DS-Bot 与任务** · Android 和 iOS 的 Bot 单聊可逐条选择插话或排队，支持折叠队列、一键回到最新消息。聊天页显示模型重试进度，通知显示 Codex 子代理任务名。
- **移动端界面与文件** · Android 和 iOS 新增巴西葡萄牙语、Plum 配色、高对比度和触感反馈开关。工作区视频可在应用内播放，重播和保存时复用已下载的文件。Android 上翻长对话更稳定，iOS 审批卡片不再随消息滚动。
- **鸿蒙** · 新增 DS-Bot 单聊和群聊，支持引用追问、拍照、Markdown 表格和轨迹搜索。普通会话可调整发送队列，失败消息可逐条重试或丢弃。
- **Codex 与 ACP** · 新增 GitHub Copilot CLI 文本对话。Antigravity 支持恢复和分叉会话。移动端 Codex 支持长截图、父子会话跳转和分批加载历史，修复历史缺失和提问排在回复之后的问题。
- **Harness 0.3.0-rc.4** · 手机端回答限时提问时，选择选项或点入输入框会请求取消倒计时，Host 确认后生效。Computer Use 支持只读查询，应用访问和系统输入仍须在 Host 授权。
- **桌面端** · 恢复任务完成通知。Remote 设置可查看蜂巢成员、调整本机成员权限。没有共享模型时隐藏空列表。Windows 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。
- **插件授权** · Host 可在「第三方插件授权」中按插件开放 RPC 和 HTTP 接口。已授权设备默认可用 DS-Bot，关闭后重启仍保持关闭。原有固定接口无需重新授权，第三方插件新增接口需单独确认。
- **配对与自部署** · 扫码配对时至少一端须已登记在部署者账号下。撤销后需重新扫码，不影响其他 Host。无界面 Host 可保留设备身份重新授权。
- **连接恢复** · Android 后台最多重连三次，iOS 回到前台时检查连接。重连后可重试读取历史和恢复订阅，不重发消息或审批。网关改派后，Host 和桌面端自动更新地址。修复 Linux 上 WebRTC 直连卡顿，未协商 TURN 时跳过多余的连接尝试。
- **独立 P2P SDK** · 同一局域网内的两台 Node.js 设备可用 `mode: 'lan'` 和相同的 `pairKey` 直连，无需信令服务器。

## English

- **DSH Go Hive (experimental)** · Enable Hive mode in Remote settings on trusted computers. From your phone, group DSH, Codex and ACP agents across those computers, broadcast messages, mention members or reassign tasks.
- **Mobile chats** · On Android and iOS, quote several passages, copy a full reply, fork from a message or press Enter on a hardware keyboard to send. Keep chatting during `/compact`.
- **History and tool calls** · On supported Hosts, enable “Compact conversations” and reopen a chat to hide routine tool calls that succeeded. Messages, errors and delivered files stay visible. Live activity is unchanged.
- **DS-Bot and tasks** · In DS-Bot direct chats on Android and iOS, steer or queue each message, collapse the queue or jump to the latest reply. Chats show model retries. Notifications name Codex subagent tasks.
- **Mobile interface and files** · Android and iOS add Brazilian Portuguese, a Plum theme, high contrast and a haptics switch. Play workspace videos in the app and reuse downloads for replay or saving. Android better preserves your place in long chats. On iOS, approval cards stay put as messages scroll.
- **HarmonyOS** · Added DS-Bot direct and group chats, quoted replies, camera capture, Markdown tables and activity search. Manage queued messages and retry or discard individual failures in regular chats.
- **Codex and ACP** · Chat with GitHub Copilot CLI and resume or fork Antigravity sessions. Mobile Codex supports long screenshots, switching between parent and child sessions, and loading history in batches. Fixed missing history and questions appearing below replies.
- **Harness 0.3.0-rc.4** · For timed questions on mobile, selecting an option or focusing the input asks the Host to cancel the countdown. It stops when the Host confirms. Computer Use status is read-only. App access and system input still require approval on the Host.
- **Desktop** · Task notifications are back. View Hive members and adjust local members’ permissions in Remote settings. Empty shared model lists are hidden. On Windows, native Codex installed via npm no longer opens a terminal window.
- **Plugin permissions** · Grant RPC and HTTP access per plugin under Third-party plugin access on the Host. DS-Bot is on by default for authorized devices and stays off across restarts if disabled. Existing built-in routes need no new approval. New third-party endpoints require confirmation.
- **Pairing and self-hosting** · QR pairing requires one or both devices to be registered to the operator’s account. Pair again after revocation without interrupting other Hosts. Reauthorize a headless Host without changing its identity.
- **Connection recovery** · Android retries up to three times in the background. iOS checks the connection on return. Both retry history reads and subscriptions without resending messages or approvals. Hosts and desktop clients refresh gateway addresses after redirects. Fixed a WebRTC connection stall on Linux. Clients skip TURN when the gateway hasn’t negotiated it.
- **Standalone P2P SDK** · Two Node.js peers on the same LAN can connect using `mode: 'lan'` and a shared `pairKey` without a signaling server.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级前停止所有 Harness 进程并备份配置与凭据。TUI 从 0.6.11 或更早版本升级时，先移除旧版 `ds-harness-remote-tui` 再安装。鸿蒙 HAP 须沿用原签名，旧草稿不会自动恢复，请提前保存。

Upgrade the client and Host together. Stop all Harness processes and back up profiles and credentials first. For TUI 0.6.11 or earlier, remove `ds-harness-remote-tui` before reinstalling. On HarmonyOS, keep the original signing certificate and save old drafts first. They won’t restore automatically.

## 鸣谢 / Acknowledgments

感谢每一位提交代码、完善文档、审阅 PR、报告问题和参与测试的贡献者。特别感谢 @dreamfarer-space 审阅其他贡献者的 51 个 PR，也感谢 @margorita114514 为 7 个 PR 提供审阅意见。

Thank you to everyone who contributed code or documentation, reviewed pull requests, reported issues or tested this release. Special thanks to @dreamfarer-space for reviewing 51 pull requests from fellow contributors and to @margorita114514 for reviewing seven.

- **移动端与 Agent / Mobile and agents** · @gcnyin (#1040, #1053, #1055, #1077, #1086)、@dreamfarer-space (#969, #1004)、@zzalancelot (#1049, #1051, #1052)、@canghai666x (#1028)、@karlmoriaty (#1106)
- **鸿蒙、蜂巢与配对 / HarmonyOS, Hive and pairing** · @lzl19900514 (#1083)、@chengxuyuanXie (#1013, #1071, #1072, #1073, #1096)、@ccch1mneyyy (#1091)、@Chsw-CC (#961)、@liguobao (#1057, #1085, #1088, #1097, #1101, #1103)
- **Host、模型共享与连接 / Hosts, model sharing and connectivity** · @liguobao (#1109, #1111)、@karlmoriaty (#1060, #1068, #1069)、@luojiyin1987 (#1027, #1062, #1093)、@ashishdhillon (#1056)、@gongfpp (#995, #1075)、@yuxuan-fan (#1000)
- **浏览器、打包与文档 / Browser, packaging and docs** · @smmisha (#1011)、@YZz-S (#1063)、@exfps (#976)
- **移动端与无障碍反馈 / Mobile and accessibility reports** · @HUSTHKX (#832)、@myshzzx (#977)、@arbsaad (#998)、@henry-hugo-zane (#1036)、@gcnyin (#959, #966, #985, #1002)
- **网络与连接反馈 / Connectivity reports** · @JunKoProject (#965)、@didyhu (#993)、@YuanFen666 (#826)、@Cavalier0410 (#1066)、@BD1CKD (#1076, #1084)、@tonylyu66 (#1105)
- **Host 与工具反馈 / Host and tooling reports** · @hairyf (#989)、@swimmwatch (#1023)、@reflux-mow (#1024)、@Jetsly (#1043)、@VinciBeans (#1044)、@Minervaowl7 (#1064)、@Starsky16 (#1065)、@karlmoriaty (#1074)、@ZZFFLL (#1100)
- **Agent 与模型共享反馈 / Agent and model sharing reports** · @frankming123 (#1018)、@sharkisyou (#1025, #1026)、@gcnyin (#1038, #996)
