# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

### Android 与 iOS 通用

- **文字选择与引用** · 长按助手回复，选中文字后点「询问智能体」，可连续引用多段并折叠引用卡片。复制整轮回复时会略过工具输出。上传附件时追加的引用会保留在下一条草稿中。
- **输入与会话** · 普通和展开的输入框都支持外接键盘按 Enter 发送。支持分叉的会话可从指定消息创建分支。归档 Harness 会话或删除快捷提示词后，6 秒内可撤销。
- **DS-Bot 单聊** · Bot 忙碌时，每条新消息都可以单独选择「插话」或「排队」。队列可折叠，翻看历史后可一键回到最新消息。
- **Codex** · 支持发送长截图、查看子代理并在父子会话间跳转。修复切换模型提供商后会话和历史缺失，以及回执迟到或重新加载历史时提问排在回复之后的问题。
- **上下文压缩** · 运行 `/compact` 时仍可发送普通消息，也能在聊天页停止压缩。Host 未确认结果时会保留提示。停止压缩后立即切换会话，不会误停新会话的任务。
- **聊天界面** · 移除对话顶部的毛玻璃遮罩，减少长对话流式输出时的重复排版，修复工具卡片折叠后露出多余文字的问题。
- **任务进度** · 收件箱区分运行中和已完成的任务，子代理通知显示具体任务名。中途打开会话也能看到模型重试进度，失败详情可长按复制。
- **外观与触感** · 提供 13 套强调色，包括 Plum。高对比度可跟随系统或手动设置，改善选区、输入焦点、代码和终端的可读性。触感反馈可单独关闭。
- **视频与图片** · 工作区视频可在应用内播放，重播和保存时复用已下载的视频，重新打开时可读取同一版本的加密缓存。聊天图片可复用缓存，较大的 GIF 点按后播放。
- **连接与会话恢复** · 复网后错开重连时间，条件允许时从中继切回直连。连上 Host 后，若加载历史或恢复订阅遇到临时故障，应用会沿用当前连接，最多重试两次，不会重发消息或审批。

### Android

- **选词与复制** · 可从系统选词菜单打开「询问智能体」。同一轮回复的正文即使隔着工具卡片，也能跨段拖选。
- **滚动与导航** · 切换会话或聊天区域高度变化时，更稳定地跟随最新消息或保留上翻位置。侧栏可显示更长的名称。页面切换时减少振动，并遵循系统振动设置。
- **视频播放** · 内置播放器无法播放工作区视频时，可选择其他播放器。
- **后台重连** · 应用在后台与 Host 断开后，会错开时间尝试重连，最多三次。断网时暂停重连，短暂连上又断开不会重置次数。

### iOS

- **文本选择** · iOS 17 及以上可直接跨工具卡片拖选同一轮回复的正文。较早版本可用选择面板。
- **审批** · 待审批卡片移出聊天滚动列表，回复自动滚动时也能点中审批按钮。
- **文件保存** · 系统确认保存成功后立即提示结果，无需等待缓存写入。
- **前台恢复** · 回到前台时检查已有连接。若挂起前已断网，会先刷新网络状态再决定是否重连。

### 鸿蒙

- **DS-Bot** · 新增单聊和群聊，支持查看历史和流式回复。Bot 目前仅支持发送文字，连接只读 Host 时无法发送。未确认接收时保留草稿和引用。
- **消息排队与重试** · 普通会话的排队消息显示在输入框上方，可提前发送或移出队列。发送失败的消息可逐条重试或丢弃，重试时保留原文、图片和发送方式。
- **阅读与输入** · 支持选中文字后引用、折叠引用卡片、查看 Markdown 表格和整块复制代码。思考过程默认折叠，点击 Host 文件路径可跳到指定行。
- **图片与附件** · 输入框新增拍照入口，Host 支持时可上传文件。修复发送后图片重复显示、顺序错乱和切换会话后残留旧图片的问题。
- **工作区与轨迹** · 可从工作区分组直接新建会话，长按复制完整目录。轨迹支持搜索和按类别筛选。修复切换智能体与 DS-Bot 时选中状态不刷新的问题。

### 桌面端与 Remote Web

- **任务通知** · 恢复本地和远程任务完成通知。点击通知后若无法打开会话，仍保留未读状态。
- **启动与设置** · 启动时减少重复查询。重新打开远程会话时，从 Host 获取最新权限。配对失败时显示服务器返回的原因。Remote Web 按界面语言显示默认浏览器名称。
- **Windows** · 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。修复 Hyper-V 外部交换机下的局域网网卡识别问题。
- **macOS** · 桌面自带的 Node 无法加载原生 WebRTC 时，插件会继续检查 Homebrew、nvm 和 fnm 安装的 Node。仍需回退到 werift 时，日志会说明原因。

### Host 插件

- **Agent 接入** · 新增 GitHub Copilot CLI 文本对话。Antigravity 支持恢复会话、从指定消息分叉和同步运行状态。
- **第三方插件授权** · 在 Remote 设置中按插件查看和授权已核实的 RPC 方法。新增方法需再次授权。手动白名单移至「高级设置」，编辑时不会重新启用已停用的授权。
- **登录与设备信任** · 无界面 Host 可保留设备身份重新授权。修复并发登录导致新凭据失效、退出后旧请求恢复授权，以及长设备名导致信任记录加载失败的问题。
- **网关切换** · Host 断线后首次自动重连原网关时，若命中缓存，WebSocket 升级超时从 30 秒缩短到 10 秒。网关改派后，Host 和桌面端会重新查询地址。
- **直连与中继** · 修复部分 Tailscale 路由误标为局域网直连的问题。ICE 配置为空或仅指定 TURN 时，不再自动使用内置的 Google STUN 服务。
- **模型共享** · 修复跨设备传递模型共享状态的问题，分批处理集中返回的内容，减少流式回复中断。

### DSH Go 蜂巢（实验性）

- **会话** · 支持单聊、群聊和恢复 Codex、ACP 会话。修复切换模型提供商后 Codex 历史缺失和旧版 Antigravity 会话显示不全的问题。
- **跨主机协作** · 在互信的 Host 上启用「蜂窝模式」，再在已配对手机上打开「和其他设备互通」，即可跨主机群发、点名和派单。访客自动匹配本机工作区。
- **成员与权限** · 在 Remote 设置中展开「蜂窝模式」，每行显示成员名、主机名和权限。可切换本机成员的权限，其他主机的成员只读。移除成员或删除群会保留后端原始会话。
- **群发与派单** · 修复加载技能目录后群发中断的问题。席位切回原主机后仍可接收已有待办，访客退回的任务也能重新指派给另一台主机上的成员。

### 自部署 Server 与设备配对

- **扫码配对** · 配对双方至少一端须已登记在部署者账号下。每次扫码只授权本次确认的 Host 和客户端，撤销后需重新扫码确认。
- **多主机连接** · 同时连接多台 Host 时，尝试重连已撤销配对的设备不会中断其他 Host 的连接。

### TUI 与独立 SDK

- **TUI 插件** · 从当前 DSH 安装目录加载官方 Host API，避免额外安装固定版本的模块。
- **P2P SDK** · 同一局域网内的两台 Node.js 设备可用 `mode: 'lan'` 和相同的 `pairKey` 直连，无需信令服务器。该模式不支持浏览器，超时后不会回退到共享服务。

## English

### Android and iOS

- **Selection and quotes** · Long-press a reply and tap Ask Agent to quote selected text. Add multiple passages or collapse the quote cards. Copying a full reply skips tool output. Quotes added during an upload stay in your next draft.
- **Composer and sessions** · Press Enter on a hardware keyboard to send from either composer size. Fork a supported chat from a message. You have six seconds to undo archiving a Harness chat or deleting a saved prompt.
- **DS-Bot direct chats** · While a Bot is busy, choose Steer or Queue for each message. Collapse the queue or jump back to the latest message after reading earlier replies.
- **Codex** · Send long screenshots and switch between parent and subagent sessions. Fixed missing sessions and history after switching providers, and questions appearing below replies when acknowledgments arrive late or history reloads.
- **Context compaction** · Send regular messages during `/compact` or stop compaction from the chat. A notice stays visible if the Host cannot confirm the result. Switching chats after tapping Stop no longer interrupts a task in the new chat.
- **Chat layout** · Removed the blur at the top of chats. Streaming replies require fewer layout updates in long chats. Collapsed tool cards no longer show stray text.
- **Task progress** · The inbox distinguishes running and completed tasks. Subagent notifications show the task name. Open a chat mid-run to see model retries, or long-press error details to copy them.
- **Appearance and haptics** · Choose from 13 accent palettes, including Plum. High contrast can follow the system or be set manually, improving text selection, focus indicators, code and terminal colors. Haptics have a separate switch.
- **Video and images** · Play workspace videos in the app, reuse downloads for replay and saving, and reopen unchanged videos from the encrypted cache. Chats reuse cached images and play large GIFs on tap.
- **Connection and session recovery** · The apps stagger reconnects when the network returns and switch from relay to a direct connection when possible. If history or subscriptions fail to load temporarily after reconnecting, the app retries up to twice on the same connection without resending messages or approval decisions.

### Android

- **Text selection** · Open Ask Agent from the system selection menu. Drag across paragraphs in a single reply, even across tool cards.
- **Scrolling and navigation** · Switching chats or resizing the message list keeps your reading position or follows the latest message more reliably. The sidebar shows longer names. Navigation vibrates less and respects system settings.
- **Video playback** · Choose another player if the built-in player cannot open a workspace video.
- **Background recovery** · For a previously connected Host, Android staggers up to three background retries. Attempts pause while offline, and a brief reconnect does not reset the limit.

### iOS

- **Text selection** · On iOS 17 or later, select text across tool cards in a single reply. Earlier versions use the selection panel.
- **Approvals** · Approval cards stay outside the scrolling message list so automatic scrolling no longer interferes with taps.
- **File saving** · The app confirms a save as soon as iOS does, without waiting for the cache write.
- **Foreground recovery** · The app checks the connection when you return. If the device was offline before suspension, it refreshes network status before deciding whether to reconnect.

### HarmonyOS

- **DS-Bot** · Open direct and group chats with history and streaming replies. Bots accept text only. Sending is disabled on read-only Hosts. Drafts and quotes stay in place until the Bot confirms receipt.
- **Queues and retries** · In regular chats, use the queue above the composer to send a message early or remove it. Retry or discard failed messages individually. Each retry keeps the original text, images and send mode.
- **Reading and composing** · Quote selected text, collapse quote cards, read Markdown tables and copy entire code blocks. Reasoning starts collapsed. Tap a Host file path to jump to a specific line.
- **Images and attachments** · Take a photo from the composer or upload files on supported Hosts. Fixed duplicate images, incorrect image order and images carrying over to another chat.
- **Workspaces and activity** · Start a chat from a workspace group, long-press to copy its full path, and search or filter activity by category. Fixed stale selection indicators when switching between agents and DS-Bot.

### Desktop and Remote Web

- **Task notifications** · Desktop notifications are back for completed local and remote tasks. A notification stays unread if it cannot open the chat.
- **Startup and settings** · Startup makes fewer duplicate requests. Reopening a remote chat refreshes its permissions from the Host. Pairing errors show the server’s reason. Remote Web displays the default browser name in the interface language.
- **Windows** · Launching native Codex installed via npm no longer opens a terminal window. Fixed LAN adapter detection with Hyper-V external switches.
- **macOS** · If the bundled Node runtime cannot load native WebRTC, the plugin checks Node installations from Homebrew, nvm and fnm. Logs explain any fallback to werift.

### Host plugin

- **Agent integrations** · Chat with GitHub Copilot CLI using text. Resume Antigravity sessions, fork from a message and follow live status.
- **Third-party permissions** · Review and authorize verified RPC methods by plugin in Remote settings. New methods require fresh approval. Editing the manual allowlist under Advanced settings no longer reactivates disabled grants.
- **Sign-in and device trust** · Reauthorize a headless Host without changing its identity. Concurrent sign-ins no longer invalidate fresh credentials, pending requests cannot sign you back in after sign-out, and long device names no longer prevent trust records from loading.
- **Gateway changes** · On the first automatic retry to the same cached gateway, the Host waits 10 seconds instead of 30 for the WebSocket upgrade. Hosts and desktop clients refresh the address after a redirect.
- **Direct connections and relay** · Fixed some Tailscale routes incorrectly labeled as LAN. Empty or TURN-only ICE configurations no longer fall back to the built-in Google STUN service.
- **Model sharing** · Fixed model sharing state across devices. Bursts of streamed output are now processed in batches to reduce interruptions.

### DSH Go Hive (experimental)

- **Conversations** · Chat with individual agents or groups and resume Codex and ACP sessions. Fixed missing history across Codex providers and incomplete older Antigravity sessions.
- **Cross-Host groups** · Enable Hive on trusted Hosts and turn on cross-device sharing on the paired phone to broadcast, mention members and assign tasks across Hosts. Guests automatically select a local workspace.
- **Members and permissions** · Expand Hive in Remote settings to see each member, Host and permission mode on one line. Change permissions for local members. Members on other Hosts are read-only. Removing a member or group preserves the original backend sessions.
- **Broadcasts and assignments** · Fixed broadcasts stopping after the skill catalog loaded. A seat moved back to its original Host can receive existing tasks. Group owners can reassign a returned task to a member on another Host.

### Self-hosted Server and device pairing

- **QR pairing** · At least one device must be registered to the operator’s account. Each scan authorizes only the confirmed Host and client. Pair again after revocation.
- **Multiple Hosts** · Trying to reconnect a device after its pairing was revoked leaves other Host connections intact.

### TUI and standalone SDK

- **TUI plugin** · The plugin loads the official Host API from the current DSH installation instead of installing a pinned copy.
- **P2P SDK** · Two Node.js peers on the same LAN can use `mode: 'lan'` with a shared `pairKey` to connect without a signaling server. This mode is unavailable in browsers and never falls back to a shared service on timeout.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。

- **TUI** · 从 0.6.11 或更早版本升级时，请先在对应 profile 中移除旧版 `ds-harness-remote-tui`，再重新安装，避免旧依赖导致连接模块被禁用。
- **鸿蒙** · 覆盖安装鸿蒙 HAP 须沿用原签名证书。旧版草稿升级后保留在本地，但不会自动填入会话，请提前保存所需内容。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials.

- **TUI** · When upgrading from 0.6.11 or earlier, remove `ds-harness-remote-tui` from the affected profile before reinstalling it. Leftover dependencies can disable the connection module.
- **HarmonyOS** · Use the original signing certificate for HarmonyOS updates. Save any drafts you need first. Older HarmonyOS drafts stay on the device but cannot be restored automatically.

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
