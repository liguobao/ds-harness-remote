# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

### Android 与 iOS

- **选中后追问** · 长按助手回复，选中需要的文字，点「询问智能体」即可把它放进输入框。可以连续引用多段，展开或收起引用卡片，写好问题后再发送。Android 也可从系统选词菜单打开「询问智能体」。上传文件时新加的引用会留在下一条草稿里。
- **跨段选择与复制** · 在 Android 或 iOS 17 及以上版本中，即使两段文字之间隔着工具卡片，也能直接跨段拖选同一轮回复的正文。较早的 iOS 版本可用选择面板。点回复底部的「复制」可复制整轮正文，不夹带工具输出。
- **键盘与快捷操作** · 普通和展开的输入框都支持外接键盘按 Enter 发送。支持分叉的会话可直接从指定消息创建分支。归档 Harness 对话或删除快捷提示词后，6 秒内可撤销。
- **DS-Bot 单聊** · Bot 忙碌时，每条新消息都能单独选「插话」或「排队」。队列可以折叠，翻看历史后可一键回到最新消息。
- **长对话与图片** · 减少流式回复时的重复排版和搜索计算，优化文件预览。聊天图片可复用缓存，较大的 GIF 点按后再播放。修复附件缓存校验问题。
- **压缩上下文** · 运行 `/compact` 时仍可发送普通消息，停止按钮会保留在聊天页。其他命令需等压缩结束后再执行。如果 Host 没有确认压缩结果，聊天页会保留提示。点击停止压缩后，即使马上切换会话，也不会误停新会话里的任务。
- **视频与文件** · 工作区视频可在应用内播放。重播和保存时可复用已下载的视频，再次打开时可读取同一版本的加密缓存。Android 内置播放器无法播放时，可选择其他播放器。iOS 在系统确认保存后立即提示结果，无需等待缓存写入。
- **外观与触感** · 现在有 13 套强调色可选，包括 Plum。高对比度可跟随系统或手动开关，改善选中文字、输入焦点、代码和终端的可读性。新增触感反馈开关，Android 同时遵循系统振动设置，减少页面切换时的振动。
- **聊天界面** · 移除对话顶部的毛玻璃遮罩，修复工具调用折叠后仍露出一行文字的问题。Harness 时间线的进度条新增扫光动画。Android 侧栏可显示更长的名称。
- **任务进度与审批** · 待处理收件箱里，运行中和已完成的任务更容易区分。中途打开会话也能看到模型重试进度，失败详情可长按复制。iOS 将待审批卡片移出滚动列表，避免自动滚动时点不中。
- **Codex 消息顺序** · 修复提问有时排在回复后面的问题。即使中途插话、发送回执迟到或重新加载历史记录，提问也会显示在对应回复之前。
- **阅读位置** · Android 切换会话或聊天区域高度变化时，底部跟随和上翻阅读位置更稳定。
- **断线恢复** · Android 在后台断线后会分散重连时间，最多尝试三次。iOS 回到前台时会检查连接。两端在网络恢复后都会错开重连时间，条件允许时从中继切回直连。
- **会话恢复** · 重新连上 Host 后，如果读取历史消息或恢复订阅遇到临时故障，应用会沿用当前连接，最多再试两次。已发送的消息和审批操作不会重复提交。

### 鸿蒙

- **DS-Bot 与排队** · 可进入单聊和群聊，查看历史与流式回复。Bot 目前仅支持发送文字，连接只读 Host 时无法发送。普通会话的排队消息单独显示在输入框上方，Host 确认后可插队或移出。
- **阅读与输入** · 可选中文字引用、折叠引用卡片、查看 Markdown 表格、整块复制代码，点击 Host 文件路径可跳到指定行。思考过程默认折叠。输入框新增拍照入口，Host 支持时还可上传文件。
- **工作区与轨迹** · 可直接从工作区分组新建会话，长按复制完整目录。轨迹支持搜索和按类别筛选。修复切换智能体与 DS-Bot 时选中状态不刷新、会话分组残留和发送图片后重复显示的问题。
- **会话切换** · 切换会话时清除待发图片，返回列表或重连后继续遵守 Bot 发送限制。斜杠命令不再误入待发队列。
- **发送与重试** · Bot 未确认接收时保留草稿和引用。普通会话中，发送失败的消息可以逐条重试或丢弃。重试保留原文、图片和发送方式。主机确认收到后，消息会从失败列表移除。断开连接时会清空列表。
- **图片顺序** · 同一张图多次出现时，后面的图片仍按原顺序显示。切换账号、主机或会话后，旧图片不会串到新会话。

### Agent、Host 与多设备

- **Agent** · 新增 GitHub Copilot CLI 文本对话。Antigravity 支持恢复会话、从指定消息分叉并同步运行状态。Android 和 iOS 修复切换模型提供商后 Codex 工作区会话和历史消息缺失的问题，支持发送长截图、查看子代理并在父子会话间跳转。待处理事项和通知显示子代理任务名。
- **自部署与多设备** · 扫码配对时至少一端须已登记在部署者账号下。撤销配对后，双方需要重新扫码确认，单独登录不会恢复这段授权。可以同时连接多台 Host，撤销其中一台的配对后，再次连接它不会中断其他 Host。修复长设备名导致 Host 重启时无法加载信任记录的问题。
- **Host 与登录** · 无界面 Host 可以在保留设备身份的情况下重新授权。扫码配对完成后，设置页会立即刷新登录状态。修复并发登录导致新凭据失效、退出后旧登录请求又恢复授权的问题。
- **桌面体验** · 启动时减少重复的状态查询。桌面新增任务通知，跳转失败时仍保留未读状态。Windows 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。
- **第三方插件授权** · 在 Host 的 Remote 设置中按插件查看和授权已核实的 RPC 方法。插件新增方法后需要再次授权。手动白名单移至「高级设置」，并附有[只读示例插件](https://github.com/liguobao/ds-harness-remote/tree/main/examples/dsh-rpc-demo)。修复编辑白名单时可能重新启用已停用授权的问题。
- **网关切换** · 断线后，Host 首次自动重连缓存中的原网关时，等待 WebSocket 升级的时间从 30 秒缩短到 10 秒。收到网关改派通知后，Host 和桌面客户端会重新查询网关地址。
- **蜂窝模式设置** · 在 Remote 设置中展开「蜂窝模式」，可以查看各群的成员数量。成员名、主机名和权限模式显示在同一行。本机 Agent 可切换权限，其他主机的成员只读。若无法确认能恢复原权限，系统会停用「全部放行」。并发保存设置时，各项改动不会再互相覆盖。
- **DSH Go 蜂巢（实验性）** · 支持单聊、群聊、分派任务和恢复 Codex、ACP 会话。修复跨模型提供商和旧版 Antigravity 历史遗漏。移除成员或删除群会保留后端原始会话。建群期间删除该群，不再误报创建成功。
- **蜂巢群发** · DSH Go 可分阶段加载 Agent 列表。在同一台 Host 上，Harness 加载技能目录后，DSH 和 Codex 仍可继续接收下一轮群发。
- **蜂巢任务** · 回复出错、被截断或成员中途移除时，任务可重新分派。停止任务后，迟到的回复不会写入后续对话。旧请求超时也不会中断同一成员的新任务。
- **macOS 直连** · 桌面自带的 Node 无法加载原生 WebRTC 时，插件会继续检查 Homebrew、nvm 和 fnm 等位置的独立 Node。若仍需回退到 werift，日志会说明原因。修正部分 Tailscale 子网路由被误标为局域网直连的问题。
- **连接与模型共享** · 改善共享模型集中返回大量内容时的流式输出。ICE 配置为空或仅指定 TURN 时，不再自动使用内置的 Google STUN 服务。

## English

### Android and iOS

- **Ask about a passage** · Long-press a reply, select text and tap Ask Agent to quote it in the composer. Add several quotes, collapse or expand them, then send when your question is ready. Android also offers Ask Agent in the system text selection menu. Quotes added during a file upload stay in your next draft.
- **Select and copy** · On Android and iOS 17 or later, drag across paragraphs in one reply, even across intervening tool cards. Earlier iOS versions use the selection panel. Copy at the bottom of a reply now copies the full text without tool output.
- **Keyboard and shortcuts** · Press Enter on a hardware keyboard to send from the regular or expanded composer. In supported chats, fork directly from a message. You have six seconds to undo archiving a Harness chat or deleting a saved prompt.
- **DS-Bot direct messages** · While a Bot is busy, choose Steer or Queue for each message. Collapse the queue or jump back to the latest message after reading earlier ones.
- **Long chats and images** · Streaming replies reuse more of the layout and search results. File previews need less processing, chat images use a cache and large GIFs play on tap. Fixed attachment cache validation.
- **Context compaction** · While `/compact` runs, you can send regular messages and still see the stop button in chat. Other commands must wait until it finishes. If the Host cannot confirm the result, the notice stays visible. Switching chats while cancellation is pending no longer stops a task in the new chat.
- **Video and files** · Play workspace videos in the app. Replay and save without downloading the same file again, and reopen an unchanged video from the encrypted cache when available. Android offers another player if playback fails. iOS confirms saves as soon as the system does, without waiting for the cache.
- **Appearance and haptics** · Choose from 13 accent palettes, including Plum. High contrast can follow the system or be set manually and improves text selection, focus indicators, code and terminal colors. Haptics have a separate switch. Android respects system vibration settings and vibrates less during navigation.
- **Chat layout** · Removed the blur at the top of chats and fixed a stray line of text below collapsed tool calls. Harness Timeline progress bars now animate, and the Android sidebar shows more of long names.
- **Tasks and approvals** · Running and completed tasks are easier to distinguish in the inbox. Model retries are visible even if you open a chat mid-run. Long-press error details to copy them. On iOS, approval cards sit outside the scrolling list so automatic scrolling no longer interferes with taps.
- **Codex message order** · Questions now stay above their replies, even when you steer an ongoing turn, a send acknowledgment arrives late or the app reloads chat history.
- **Reading position** · Android keeps your place more reliably when switching chats or resizing the message list.
- **Reconnecting** · After a disconnect, Android spreads out up to three background retries. iOS checks the connection when you return to the app. Both platforms stagger reconnects when the network returns and switch from relay to a direct connection when possible.
- **Restoring chats** · If loading history or restoring a subscription temporarily fails after a reconnect, the app tries up to two more times on the same connection. It never resends messages or approval decisions during recovery.

### HarmonyOS

- **DS-Bot and queues** · Open direct and group chats with history and streaming replies. Bots accept text only, and read-only Hosts disable sending. In regular chats, queued messages appear above the composer. Once the Host confirms them, send them early or remove them.
- **Reading and composing** · Quote selected text, collapse quotes, read Markdown tables, copy entire code blocks and follow Host file links to a specific line. Reasoning starts collapsed. Take a photo from the composer or upload files on supported Hosts.
- **Workspaces and activity** · Start a chat from a workspace group, long-press to copy its full path, and search or filter the activity timeline by category. Fixed stale Agent and DS-Bot selection indicators, outdated workspace groups and duplicate images after sending.
- **Switching chats** · Switching conversations clears pending images. Bot send restrictions survive navigation and reconnects. Slash commands no longer appear in the prompt queue.
- **Sending and retrying** · Drafts and quotes stay in place until the Bot confirms receipt. In regular chats, retry or discard failed messages individually. A retry keeps the original text, images and send mode. Messages acknowledged by the Host leave the list. The list clears when you disconnect.
- **Image order** · Repeated images keep their original positions. Images from a previous account, Host or conversation no longer appear in the current chat.

### Agents, Hosts and devices

- **Agents** · Chat with GitHub Copilot CLI using text. Resume Antigravity sessions, fork from a message and follow live status. Android and iOS now show Codex workspace sessions and history across providers. Attach long screenshots, view subagents and navigate between parent and child sessions. Inbox items and notifications include subagent task names.
- **Self-hosting and devices** · QR pairing requires at least one device already registered to the operator’s account. To restore a revoked pairing, scan and confirm again. Signing in alone leaves the pairing revoked. Retrying a revoked pairing leaves other Host connections intact. Fixed a startup failure when loading trusted devices with long names.
- **Hosts and sign-in** · Reauthorize a headless Host without replacing its identity. Settings refresh as soon as QR pairing completes. Concurrent logins no longer invalidate fresh credentials, and a pending login cannot sign you back in after you sign out.
- **Desktop** · Startup makes fewer duplicate status requests. Task notifications stay unread if navigation fails. On Windows, starting the native Codex binary installed via npm no longer opens a terminal window.
- **Third-party plugin permissions** · Review and authorize verified RPC methods by plugin in the Host’s Remote settings. New methods require fresh approval. The manual allowlist is under Advanced settings. A [read-only sample plugin](https://github.com/liguobao/ds-harness-remote/tree/main/examples/dsh-rpc-demo) is available. Editing the allowlist no longer reactivates disabled grants.
- **Gateway changes** · On the first automatic reconnect to the same cached gateway, the Host now waits 10 seconds instead of 30 for the WebSocket upgrade. Hosts and desktop clients look up a new gateway when the server redirects them.
- **Hive settings** · Expand Hive in Remote settings to see each group’s member count. Each row shows the member, Host and permission mode. You can change permissions for local agents. Members on other Hosts are read-only. Hive disables approval bypass if it cannot restore the previous mode. Concurrent settings changes no longer overwrite one another.
- **DSH Go Hive (experimental)** · Chat with individual agents or groups, assign tasks and resume Codex and ACP sessions. History now includes other Codex providers and older Antigravity sessions. Removing a member or deleting a group preserves the original backend sessions. Deleting a group during setup no longer produces a false success message.
- **Hive broadcasts** · Hosts now accept DSH Go’s requests to load the agent list in stages. On the same Host, DSH and Codex can both receive the next broadcast after Harness loads the skill catalog.
- **Hive tasks** · Reassign tasks after errors, truncated replies or member removal. Late replies to stopped tasks stay out of later conversations. An earlier request timing out no longer interrupts the same member’s next task.
- **Direct connections on macOS** · If the bundled Node runtime cannot load native WebRTC, the plugin also checks standalone Node installations from Homebrew, nvm and fnm. Logs explain any fallback to werift. Some Tailscale subnet routes previously labeled as LAN now appear as P2P.
- **Connections and model sharing** · Shared models handle bursts of streamed output more reliably. Empty or TURN-only ICE configurations no longer fall back to the built-in Google STUN service.

## 跨主机蜂巢 / Hive across Hosts

**蜂巢跨主机协作** · 在两台 Remote Host 的设置中启用「蜂窝模式」，再在已配对手机的 DSH Go 中打开「和其他设备互通」，即可跨主机群发、点名或派单。访客会自动匹配本机工作区。仅在设备互信时开启互通。

**跨主机派单** · 把席位临时切到其他主机再切回来，仍可给该成员分派之前创建的待办。访客退回任务后，群主也可以将它重新分派给另一台主机上的成员。

**Hive across Hosts** · Enable Hive on both Remote Hosts and turn on cross-device sharing in DSH Go on the paired phone. You can broadcast, mention members and assign tasks across Hosts. Guests automatically select a local workspace. Only enable sharing between trusted devices.

**Task reassignment** · After moving a seat to another Host and back, you can still assign it existing tasks. When a guest returns a task, the group owner can reassign it to a member on another Host.

## 升级说明 / Upgrade notes

升级 Host 前请停止所有 Harness 进程并备份配置和凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。鸿蒙旧版草稿缺少归属信息，升级后保留在本地但不会自动填入会话。请在升级前保存所需内容。

Stop all Harness processes and back up profiles and credentials before upgrading the Host. Use the original signing certificate for HarmonyOS updates. Save any drafts you need before upgrading. Older HarmonyOS drafts remain on the device but cannot be restored automatically because they lack ownership information.

## 鸣谢 / Acknowledgments

感谢每一位写代码、补文档、审阅改动和复现问题的朋友。这个版本里，从手机上选中一段话交给 Agent，到让多台主机一起工作，都离不开大家的贡献。

From quoting a passage on a phone to working across multiple Hosts, these improvements came from people who wrote code and docs, reviewed changes and helped reproduce bugs. Thank you all.

| 贡献者 / Contributor | 贡献 / Contribution | PR |
| --- | --- | --- |
| @gcnyin | 接入 GitHub Copilot CLI，完善移动端选区、触感反馈、Bot 排队和外接键盘发送<br>GitHub Copilot CLI, mobile selection, haptics, Bot queues and hardware keyboard support | [#1040](https://github.com/liguobao/ds-harness-remote/pull/1040), [#1053](https://github.com/liguobao/ds-harness-remote/pull/1053), [#1055](https://github.com/liguobao/ds-harness-remote/pull/1055), [#1077](https://github.com/liguobao/ds-harness-remote/pull/1077), [#1086](https://github.com/liguobao/ds-harness-remote/pull/1086) |
| @dreamfarer-space | 让 Android 和鸿蒙用户能选中文字后引用给 Agent<br>Ask Agent quotes from selected text on Android and HarmonyOS | [#969](https://github.com/liguobao/ds-harness-remote/pull/969), [#1004](https://github.com/liguobao/ds-harness-remote/pull/1004) |
| @zzalancelot | 优化聊天流式显示，恢复桌面任务通知和移动端 Codex 历史<br>Smoother streaming replies, desktop task notifications and Codex history on mobile | [#1049](https://github.com/liguobao/ds-harness-remote/pull/1049), [#1051](https://github.com/liguobao/ds-harness-remote/pull/1051), [#1052](https://github.com/liguobao/ds-harness-remote/pull/1052) |
| @canghai666x | 显示模型重试进度，改进会话失败提示<br>Model retry progress and clearer session errors | [#1028](https://github.com/liguobao/ds-harness-remote/pull/1028) |
| @lzl19900514 | 为鸿蒙补齐 DS-Bot、排队和 Markdown 交互<br>DS-Bot, message queues and Markdown interactions on HarmonyOS | [#1083](https://github.com/liguobao/ds-harness-remote/pull/1083) |
| @chengxuyuanXie | 改进鸿蒙思考过程折叠和文件链接，修复选中状态、图片重复和会话分组问题<br>Collapsible reasoning, file links and fixes for selection indicators, duplicate images and session grouping on HarmonyOS | [#1013](https://github.com/liguobao/ds-harness-remote/pull/1013), [#1071](https://github.com/liguobao/ds-harness-remote/pull/1071), [#1072](https://github.com/liguobao/ds-harness-remote/pull/1072), [#1073](https://github.com/liguobao/ds-harness-remote/pull/1073), [#1096](https://github.com/liguobao/ds-harness-remote/pull/1096) |
| @ccch1mneyyy | 支持仅运行 Agent 的 Host、蜂巢多主机连接和扫码配对<br>Agent-only Hosts, multi-Host Hive connections and QR pairing | [#1091](https://github.com/liguobao/ds-harness-remote/pull/1091) |
| @Chsw-CC | 让客户端显示服务端返回的配对失败原因<br>Server-provided pairing errors in the client | [#961](https://github.com/liguobao/ds-harness-remote/pull/961) |
| @karlmoriaty | 减少启动时的重复请求，支持无界面 Host 重新授权和第三方 RPC 白名单<br>Fewer startup requests, headless Host reauthorization and a third-party RPC allowlist | [#1060](https://github.com/liguobao/ds-harness-remote/pull/1060), [#1068](https://github.com/liguobao/ds-harness-remote/pull/1068), [#1069](https://github.com/liguobao/ds-harness-remote/pull/1069) |
| @luojiyin1987 | 修复跨设备模型共享的状态传递，改善 TUI 兼容性和连接日志脱敏<br>Model sharing state, TUI compatibility and safer connection diagnostics | [#1027](https://github.com/liguobao/ds-harness-remote/pull/1027), [#1062](https://github.com/liguobao/ds-harness-remote/pull/1062), [#1093](https://github.com/liguobao/ds-harness-remote/pull/1093) |
| @ashishdhillon | 提高模型共享流的缓冲上限，分批处理突发输出<br>Larger buffers and bounded batches for bursts of shared model output | [#1056](https://github.com/liguobao/ds-harness-remote/pull/1056) |
| @gongfpp | 修复 Hyper-V 外部交换机识别，让 Host 状态查询保持只读<br>Hyper-V network detection and read-only Host status checks | [#995](https://github.com/liguobao/ds-harness-remote/pull/995), [#1075](https://github.com/liguobao/ds-harness-remote/pull/1075) |
| @yuxuan-fan | 移除 ICE 配置为空或仅含 TURN 时的隐式 Google STUN 回退<br>Removed the implicit Google STUN fallback for empty or TURN-only ICE configurations | [#1000](https://github.com/liguobao/ds-harness-remote/pull/1000) |
| @smmisha | 让 Remote Web 用界面语言显示默认浏览器名称<br>Localized default browser names in Remote Web | [#1011](https://github.com/liguobao/ds-harness-remote/pull/1011) |
| @YZz-S | 补齐 GitHub 根包中的插件清单<br>Included the missing plugin manifest in the GitHub package | [#1063](https://github.com/liguobao/ds-harness-remote/pull/1063) |
| @exfps | 新增巴西葡萄牙语 README<br>Brazilian Portuguese README | [#976](https://github.com/liguobao/ds-harness-remote/pull/976) |
| @liguobao | 接入蜂巢房间，完善 iOS 选区与审批、配对授权、跨端修复与 Android 端到端验收<br>Hive rooms, iOS selection and approvals, pairing authorization, cross-platform fixes and Android end-to-end testing | [#1057](https://github.com/liguobao/ds-harness-remote/pull/1057), [#1085](https://github.com/liguobao/ds-harness-remote/pull/1085), [#1088](https://github.com/liguobao/ds-harness-remote/pull/1088), [#1097](https://github.com/liguobao/ds-harness-remote/pull/1097), [#1101](https://github.com/liguobao/ds-harness-remote/pull/1101), [#1103](https://github.com/liguobao/ds-harness-remote/pull/1103) |

特别感谢 @dreamfarer-space 审阅了其他贡献者提交的 50 个 PR，也感谢 @margorita114514 为模型共享、Host 重新授权和鸿蒙等 6 个 PR 提供审阅意见。

Special thanks to @dreamfarer-space for reviewing 50 pull requests from fellow contributors and to @margorita114514 for reviewing six, including changes to model sharing, Host reauthorization and HarmonyOS.

感谢以下朋友报告问题、提供复现线索或提出功能建议。

Thank you to these contributors for bug reports, reproduction details and feature requests.

- **移动端与无障碍 / Mobile and accessibility** · @HUSTHKX ([#832](https://github.com/liguobao/ds-harness-remote/issues/832)) · @myshzzx ([#977](https://github.com/liguobao/ds-harness-remote/issues/977)) · @henry-hugo-zane ([#1036](https://github.com/liguobao/ds-harness-remote/issues/1036)) · @gcnyin ([#959](https://github.com/liguobao/ds-harness-remote/issues/959), [#966](https://github.com/liguobao/ds-harness-remote/issues/966), [#985](https://github.com/liguobao/ds-harness-remote/issues/985), [#1002](https://github.com/liguobao/ds-harness-remote/issues/1002))
- **网络与连接 / Networking and connectivity** · @JunKoProject ([#965](https://github.com/liguobao/ds-harness-remote/issues/965)) · @didyhu ([#993](https://github.com/liguobao/ds-harness-remote/issues/993)) · @YuanFen666 ([#826](https://github.com/liguobao/ds-harness-remote/issues/826)) · @Cavalier0410 ([#1066](https://github.com/liguobao/ds-harness-remote/issues/1066)) · @BD1CKD ([#1076](https://github.com/liguobao/ds-harness-remote/issues/1076), [#1084](https://github.com/liguobao/ds-harness-remote/issues/1084)) · @tonylyu66 ([#1105](https://github.com/liguobao/ds-harness-remote/issues/1105))
- **Host 与工具 / Host and tooling** · @hairyf ([#989](https://github.com/liguobao/ds-harness-remote/issues/989)) · @swimmwatch ([#1023](https://github.com/liguobao/ds-harness-remote/issues/1023)) · @reflux-mow ([#1024](https://github.com/liguobao/ds-harness-remote/issues/1024)) · @Jetsly ([#1043](https://github.com/liguobao/ds-harness-remote/issues/1043)) · @VinciBeans ([#1044](https://github.com/liguobao/ds-harness-remote/issues/1044)) · @Minervaowl7 ([#1064](https://github.com/liguobao/ds-harness-remote/issues/1064)) · @Starsky16 ([#1065](https://github.com/liguobao/ds-harness-remote/issues/1065)) · @karlmoriaty ([#1074](https://github.com/liguobao/ds-harness-remote/issues/1074)) · @ZZFFLL ([#1100](https://github.com/liguobao/ds-harness-remote/issues/1100))
- **Agent 与模型共享 / Agents and model sharing** · @frankming123 ([#1018](https://github.com/liguobao/ds-harness-remote/issues/1018)) · @sharkisyou ([#1025](https://github.com/liguobao/ds-harness-remote/issues/1025), [#1026](https://github.com/liguobao/ds-harness-remote/issues/1026)) · @gcnyin ([#1038](https://github.com/liguobao/ds-harness-remote/issues/1038), [#996](https://github.com/liguobao/ds-harness-remote/issues/996))
