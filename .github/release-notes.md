# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

- **DSH Go 蜂巢（实验性）** · 手机上可将不同电脑上的 DSH、Codex 和 ACP 成员拉进同一个群，群发消息、点名回复或跨主机转派任务。访客自动匹配本机工作区。请只在互信的 Host 上启用「蜂窝模式」，并在已配对的手机上打开「和其他设备互通」。
- **选中后追问** · Android 和 iOS 长按助手回复可选中文字，点「询问智能体」可连续引用多段。Android 还可从系统选词菜单直接追问。在 Android 和 iOS 17 及以上版本中，即使段落之间隔着工具卡片，也能跨段拖选。复制整轮正文时会略过工具输出。
- **移动端会话** · Android 和 iOS 支持用外接键盘按 Enter 发送。支持分叉的会话可从指定消息创建分支。归档 Harness 会话或删除快捷提示词后，6 秒内可撤销。运行 `/compact` 期间仍可发送普通消息。修复停止压缩后切换会话可能误停新任务的问题。
- **DS-Bot 与任务进度** · 在 Android 和 iOS 的 Bot 单聊中，可对每条新消息选择「插话」或「排队」，支持折叠队列和一键回到最新消息。中途打开会话也能看到模型重试进度，失败详情可长按复制。待处理收件箱和通知显示 Codex 子代理的任务名。
- **移动端界面** · 新增 Plum，现有 13 套强调色。高对比度可跟随系统，触感反馈可单独关闭。优化长对话的流式排版，修复工具卡片折叠后仍露出一行文字的问题。Android 切换会话或收起键盘时更好地保留阅读位置。iOS 的审批卡片固定在滚动列表外，自动滚动时也能点中。
- **视频与图片** · Android 和 iOS 可在应用内播放工作区视频，重播和保存时复用已下载的文件。Android 可换用其他播放器，iOS 在系统确认保存后立即提示结果。聊天图片使用缓存，较大的 GIF 点按后播放。
- **鸿蒙** · 新增 DS-Bot 单聊和群聊，可发送文字、查看历史和流式回复。普通会话中可将排队消息提前发送或移出队列，发送失败后可逐条重试或丢弃。支持选中文字后追问、查看 Markdown 表格和整块复制代码。输入框新增拍照入口，Host 支持时还可上传文件。可从工作区新建会话、搜索轨迹，点击文件路径跳到指定行。
- **Codex 与 ACP** · 新增 GitHub Copilot CLI 文本对话。Antigravity 支持恢复会话、从指定消息分叉并同步运行状态。在 Android 和 iOS 上可向 Codex 发送长截图，也可在父子会话间跳转。修复切换模型提供商后历史缺失，以及回执迟到或重新加载历史时提问排在回复之后的问题。
- **桌面端与插件设置** · 恢复本地和远程任务完成通知。可在 Remote 设置中按插件授权 RPC 方法，新方法需再次确认。在「蜂窝模式」中可查看群成员和所在主机，调整本机成员权限。Windows 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。
- **设备配对与自部署** · 自部署 Server 扫码配对时，至少一端须已登记在部署者账号下。撤销后需重新扫码确认，不影响其他 Host 的连接。无界面 Host 可保留原设备身份重新授权。修复并发登录导致新凭据失效和长设备名导致信任记录加载失败的问题。
- **移动端连接恢复** · Android 在后台断线后最多重连三次，断网时暂停。iOS 回到前台时检查连接。网络恢复后，两端可从中继切回直连。若会话历史或订阅暂时无法加载，会在同一连接上最多重试两次，不会重发消息或审批。
- **Host 与连接** · 缩短 Host 断线后首次重连原网关的等待时间。网关改派后，Host 和桌面端会重新查询地址。macOS 桌面自带的 Node 无法加载原生 WebRTC 时，可改用独立安装的 Node。修复部分 Tailscale 路由误标为局域网直连的问题。共享模型分批处理集中返回的内容，减少流式回复中断。
- **独立 P2P SDK** · 同一局域网内的两台 Node.js 设备可使用 `mode: 'lan'` 和相同的 `pairKey` 直连，无需信令服务器。浏览器不支持此模式，连接超时不会回退到共享服务。

## English

- **DSH Go Hive (experimental)** · Bring DSH, Codex and ACP agents from different computers into one group on your phone. Broadcast to everyone, mention one member for a reply or reassign a task to another computer. Guests automatically select a local workspace. Enable Hive only on trusted Hosts and turn on cross-device sharing on the paired phone.
- **Ask about a passage** · On Android and iOS, long-press a reply, select text and tap Ask Agent. Quote several passages in one question. Android also offers Ask Agent in the system selection menu. Android and iOS 17 or later support selecting text across tool cards in a single reply. Copy a full reply without including tool output.
- **Mobile sessions** · On Android and iOS, press Enter on a hardware keyboard to send. Fork a supported chat directly from a message. You have six seconds to undo archiving a Harness chat or deleting a saved prompt. You can keep sending regular messages during `/compact`. Switching chats after stopping compaction no longer interrupts a task in the new chat.
- **DS-Bot and task progress** · In direct Bot chats on Android and iOS, choose Steer or Queue for each message, collapse the queue or jump to the latest message. Model retries are visible even when you open a chat mid-run. Long-press error details to copy them. Inbox items and notifications show Codex subagent task names.
- **Mobile interface** · Plum brings the number of accent palettes to 13. High contrast can follow the system, and haptics have a separate switch. Long chats render more smoothly while streaming. Collapsed tool cards no longer show stray text. Android better preserves your reading position when switching chats or dismissing the keyboard. On iOS, approval cards stay in place as replies scroll.
- **Video and images** · Play workspace videos in the Android and iOS apps and reuse downloads for replay and saving. Android offers another player if playback fails. iOS confirms saves as soon as the system does. Chats cache images and play large GIFs on tap.
- **HarmonyOS** · Send text in DS-Bot direct and group chats, read history and follow streaming replies. Manage queued messages in regular chats and retry or discard failed messages individually. Quote selected text, read Markdown tables and copy entire code blocks. Take photos from the composer and upload files on supported Hosts. Start a chat from a workspace, search the activity timeline and follow file links to a specific line.
- **Codex and ACP** · Added text chat with GitHub Copilot CLI. Resume Antigravity sessions, fork from a message and follow live status. On Android and iOS, send long screenshots to Codex and switch between parent and subagent sessions. Fixed missing history after switching providers and questions appearing below replies when acknowledgments arrive late or history reloads.
- **Desktop and plugin settings** · Desktop notifications are back for local and remote task completion. Grant RPC access by plugin in Remote settings. New methods require fresh approval. Hive lists members and their Hosts and lets you change permissions for local members. On Windows, launching native Codex installed via npm no longer opens a terminal window.
- **Device pairing and self-hosting** · QR pairing on a self-hosted Server requires at least one device registered to the operator’s account. Pair again after revocation without interrupting other Host connections. Reauthorize a headless Host without replacing its identity. Fixed concurrent sign-ins invalidating fresh credentials and long device names preventing trust records from loading.
- **Mobile connection recovery** · Android staggers up to three background retries and pauses while offline. iOS checks the connection when you return. Both apps can switch from relay back to a direct connection when the network recovers. After reconnecting, both apps retry temporary failures loading history or restoring subscriptions up to twice on the same connection without resending messages or approval decisions.
- **Hosts and connections** · The Host waits less on its first reconnect to the same cached gateway. Hosts and desktop clients refresh the address after a redirect. On macOS, the plugin can use a standalone Node installation if the bundled runtime cannot load native WebRTC. Fixed some Tailscale routes incorrectly labeled as LAN. Shared models now process bursts of output in batches to reduce streaming interruptions.
- **Standalone P2P SDK** · Two Node.js peers on the same LAN can connect with `mode: 'lan'` and a shared `pairKey` without a signaling server. Browsers do not support this mode. A timeout never triggers a fallback to a shared service.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。鸿蒙旧版草稿会保留在本地，但不会自动填入会话，请提前保存所需内容。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Use the original signing certificate for HarmonyOS updates. Save any drafts you need first. Older HarmonyOS drafts stay on the device but cannot be restored automatically.

TUI 插件改为从当前 DSH 安装目录加载官方 Host API。从 0.6.11 或更早版本升级时，请先在对应 profile 中移除旧版 `ds-harness-remote-tui`，再重新安装，以免旧依赖导致连接模块被禁用。

The TUI plugin now loads the official Host API from the current DSH installation. When upgrading from 0.6.11 or earlier, remove `ds-harness-remote-tui` from the affected profile before reinstalling it. Leftover dependencies can disable the connection module.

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
