# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

- **选中后追问** · 在 Android 和 iOS 上长按回复、选中文字，点「询问智能体」即可引用到输入框，支持连续引用多段。Android 和 iOS 17 及以上版本支持跨工具卡片选取正文。复制整轮回复时会略过工具输出。
- **输入与会话** · Android 和 iOS 支持用外接键盘按 Enter 发送。在支持分叉的会话中，可从指定消息创建分支。归档 Harness 会话或删除快捷提示词后，6 秒内可撤销。DS-Bot 单聊忙碌时可逐条选择插话或排队。
- **聊天与任务** · Android 和 iOS 优化了长对话滚动和流式排版，支持高对比度、13 套强调色和触感反馈开关。中途打开会话也能看到模型重试进度。iOS 审批卡片不再跟随消息滚动。
- **上下文压缩** · Android 和 iOS 运行 `/compact` 时仍可发送普通消息，也可在聊天页停止压缩。Host 未确认结果时会保留提示。修复停止压缩后切换会话可能误停新任务的问题。
- **视频与图片** · Android 和 iOS 可在应用内播放工作区视频，重播和保存时复用已下载的文件。Android 支持换用其他播放器，iOS 保存后立即提示结果。聊天图片可复用缓存，较大的 GIF 点按后播放。
- **鸿蒙** · 新增 DS-Bot 单聊和群聊、消息排队、选中文字后引用和拍照。Host 支持时可上传文件。支持从工作区新建会话、搜索轨迹、查看 Markdown 表格和按文件链接跳转到指定行。普通会话发送失败后，可逐条重试或丢弃。
- **Codex 与 ACP** · Android 和 iOS 支持发送长截图、查看 Codex 子代理并在父子会话间跳转。修复切换模型提供商后历史缺失，以及回执迟到或补载历史时提问排在回复之后的问题。新增 GitHub Copilot CLI 文本对话，Antigravity 支持恢复和分叉会话。
- **DSH Go 蜂巢（实验性）** · 在互信的 Host 上启用「蜂窝模式」，再在已配对手机上打开「和其他设备互通」，即可跨主机群发、点名和派单。访客自动匹配本机工作区。修复席位重新绑定或访客退回任务后，下一位成员收不到派单的问题。
- **Host 与插件** · 无界面 Host 可保留设备身份重新授权。Remote 设置支持按插件授权 RPC 方法，新增方法须再次确认。蜂窝成员、主机和权限在同一行显示。桌面端恢复任务通知，Windows 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。
- **自部署与配对** · 扫码配对时至少一端须已登记在部署者账号下。撤销后需要重新扫码确认。重连已撤销配对的设备不会中断其他 Host。修复并发登录导致新凭据失效和长设备名导致信任记录加载失败的问题。
- **移动端连接恢复** · Android 在后台分散安排最多三次重连，iOS 回到前台时检查连接。两端复网后错开重连时间。连上 Host 后，若读取历史或恢复订阅遇到临时故障，会沿用当前连接，最多重试两次，不会重发消息或审批。
- **网关与连接** · Host 断线后首次自动重连缓存中的原网关时，WebSocket 升级超时从 30 秒缩短到 10 秒。网关改派后，Host 和桌面端会重新查询地址。macOS 可用独立 Node 加载原生 WebRTC。修复部分 Tailscale 路由误标为局域网直连的问题，改善共享模型的流式显示。

## English

- **Ask about a passage** · On Android and iOS, long-press a reply and tap Ask Agent to quote several passages in the composer. Android and iOS 17 or later support selection across tool cards. Copying a full reply skips tool output.
- **Composing and sessions** · On Android and iOS, press Enter on a hardware keyboard to send, or fork a supported chat from a message. Undo archiving a Harness chat or deleting a saved prompt within six seconds. When a DS-Bot is busy in a direct chat, choose Steer or Queue for each message.
- **Chat and tasks** · Long chats scroll and render more smoothly on Android and iOS. Choose from 13 accent palettes, enable high contrast or turn off haptics. Model retry progress appears even when you open a chat mid-run. On iOS, approval cards stay in place as messages scroll.
- **Context compaction** · On Android and iOS, send regular messages during `/compact` or stop compaction from the chat. A notice stays visible if the Host cannot confirm the result. Switching chats after tapping Stop no longer interrupts a task in the new chat.
- **Video and images** · Play workspace videos in the Android and iOS apps and reuse downloads for replay and saving. Android offers an external player, and iOS confirms saves immediately. Chats reuse cached images and play large GIFs on tap.
- **HarmonyOS** · Added DS-Bot direct and group chats, message queues, quoting selected text and camera capture. Upload files on supported Hosts. Start chats from a workspace, search the activity timeline, read Markdown tables and follow file links to a specific line. Retry or discard failed messages individually in regular chats.
- **Codex and ACP** · Android and iOS support long screenshots and navigation between Codex parent and subagent sessions. Fixed missing history after switching providers and questions appearing below their replies when acknowledgments arrive late or history reloads. Added GitHub Copilot CLI text chat and support for resuming and forking Antigravity sessions.
- **DSH Go Hive (experimental)** · Enable Hive on trusted Hosts and turn on cross-device sharing on the paired phone to broadcast, mention members and assign tasks across Hosts. Guests automatically select a local workspace. Fixed missed assignments after moving a seat back to a Host or reassigning a returned task.
- **Hosts and plugins** · Reauthorize a headless Host without replacing its identity. Grant RPC access by plugin in Remote settings and approve new methods separately. Hive shows each member, Host and permission mode on one line. Desktop task notifications are back. On Windows, launching native Codex installed via npm no longer opens a terminal window.
- **Self-hosting and pairing** · QR pairing requires at least one device registered to the operator’s account. Pair again after revocation. Retrying a revoked pairing leaves other Host connections intact. Fixed concurrent sign-ins invalidating fresh credentials and long device names preventing trust records from loading.
- **Mobile connection recovery** · Android staggers up to three background retries. iOS checks the connection on return to the foreground. Both apps stagger reconnects when the network returns. After reconnecting, they retry temporary history or subscription failures up to twice on the same connection without resending messages or approval decisions.
- **Gateways and connections** · On the first automatic reconnect to the same cached gateway, the Host waits 10 seconds instead of 30 for the WebSocket upgrade. Hosts and desktop clients refresh the address after a redirect. macOS can use standalone Node to load native WebRTC. Fixed some Tailscale routes incorrectly labeled as LAN and improved streaming during bursts of shared model output.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。鸿蒙旧版草稿升级后保留在本地，但不会自动填入会话，请提前保存所需内容。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Use the original signing certificate for HarmonyOS updates. Save any drafts you need first. Older HarmonyOS drafts stay on the device but cannot be restored automatically.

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
