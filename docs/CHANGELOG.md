# Changelog

版本条目保留发布时的功能和验证范围；当前使用方式与限制见[文档入口](README.md)和[版本兼容](compatibility.zh.md)。

## 0.6.13 — 待发布

### 中文

- **本地会话聚合** · 开启 `sessionAggregation` 后，远端 Host 的 DSH 工作区及其会话可并入本地「远端会话」侧栏，而不替换当前窗口。会话仍使用原生聊天、归档、置顶与上下文菜单；项目分组支持折叠，悬停显示工作目录、来源、设备与运行状态。
- **可选并入 Codex/ACP 工作区** · 原有 DSH、Codex、Copilot、Cursor、Antigravity、Pi、OpenCode、Claude、Hermes、Kimi 及自定义 ACP 工作区列表行首新增勾选框。DSH 默认全选并可取消；其他工作区默认不勾选。修改勾选只更新本地选择，不立即连接或刷新，点击底部「同步所选工作区」后一次应用整份选择。
- **准确的工作区归属** · 远端会话按原始 Workspace 成员关系分组，`cwd` 不再把远端「未分组」会话误计入某个项目；DSH 首次拉取会话列表前先加载工作区归属。每个 Codex/ACP 虚拟源只投影启动时选中的工作区，避免多选后会话重复。
- **生命周期与连接** · Codex/ACP 工作区使用独立虚拟 Harness，保留到取消勾选、断开远端或关闭 DSH。取消全部选择会清理该 Host 的聚合来源并释放租约；远端 Host 版本仍按兼容性规则校验。
- **文档与测试** · 新增中英文聚合使用说明，以及虚拟 Harness 生命周期、批量选择、工作区子集、未分组归属和虚拟源去重测试。
- **版本** · 本地版本号从 0.6.12 升至 0.6.13。

### English

- **Local session aggregation** · With `sessionAggregation` enabled, remote Host DSH Workspaces and their Sessions join the local **Remote sessions** sidebar without replacing the current window. Sessions use native chat, archive, pin and context-menu actions; project groups collapse, while hover shows cwd, source, device and running state.
- **Optional Codex/ACP Workspaces** · Every original DSH, Codex, Copilot, Cursor, Antigravity, Pi, OpenCode, Claude, Hermes, Kimi and custom ACP workspace row now starts with a checkbox. DSH is selected by default and can be unchecked; other workspaces start unchecked. Toggling only edits a local draft: nothing connects or reloads until the bottom **Sync selected workspaces** action applies the whole set once.
- **Accurate Workspace ownership** · Remote Sessions group by original Workspace membership, so cwd no longer folds remote **Ungrouped** Sessions into a project. DSH Workspace membership is loaded before its first Session list. Each Codex/ACP virtual source is scoped to the Workspace selected at startup, preventing duplicated Sessions when several Workspaces are checked.
- **Lifecycle and transport** · Codex/ACP Workspaces use a dedicated virtual Harness held until unchecked, remotely disconnected or DSH closes. Clearing every selection removes the Host's aggregated sources and releases leases; remote Host compatibility checks still apply.
- **Docs and tests** · Added bilingual aggregation usage docs and coverage for virtual Harness lifecycle, batched selection, Workspace subsets, Ungrouped ownership and virtual-source deduplication.
- **Version** · Local version bumped from 0.6.12 to 0.6.13.

## 0.6.12 — 待发布

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

### 中文

#### Android 与 iOS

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
- **滚动与连接** · Android 切换会话或聊天区域高度变化时，底部跟随和上翻阅读位置更稳定。两端都改进了切换网络后的连接恢复，限制后台重试，并在条件允许时从中继恢复直连。

#### 鸿蒙

- **DS-Bot 与排队** · 可进入单聊和群聊，查看历史与流式回复。Bot 目前仅支持发送文字，连接只读 Host 时无法发送。普通会话的排队消息单独显示在输入框上方，Host 确认后可插队或移出。
- **阅读与输入** · 可选中文字引用、折叠引用卡片、查看 Markdown 表格、整块复制代码，点击 Host 文件路径可跳到指定行。思考过程默认折叠。输入框新增拍照入口，Host 支持时还可上传文件。
- **工作区与轨迹** · 可直接从工作区分组新建会话，长按复制完整目录。轨迹支持搜索和按类别筛选。修复切换智能体与 DS-Bot 时选中状态不刷新、会话分组残留和发送图片后重复显示的问题。
- **会话切换** · 切换会话时清除待发图片，返回列表或重连后继续遵守 Bot 发送限制。斜杠命令不再误入待发队列。
- **发送与重试** · Bot 未确认接收时保留草稿和引用。普通会话中，发送失败的消息可以逐条重试或丢弃。重试保留原文、图片和发送方式。主机确认收到后，消息会从失败列表移除。断开连接时会清空列表。
- **图片顺序** · 同一张图多次出现时，后面的图片仍按原顺序显示。切换账号、主机或会话后，旧图片不会串到新会话。

#### Agent、Host 与多设备

- **Agent** · 新增 GitHub Copilot CLI 文本对话。Antigravity 支持恢复会话、从指定消息分叉并同步运行状态。Android 和 iOS 修复切换模型提供商后 Codex 工作区会话和历史消息缺失的问题，支持发送长截图、查看子代理并在父子会话间跳转。待处理事项和通知显示子代理任务名。
- **自部署与多设备** · 扫码配对时至少一端须已登记在部署者账号下。撤销配对后，双方需要重新扫码确认，单独登录不会恢复这段授权。可以同时连接多台 Host，撤销其中一台的配对后，再次连接它不会中断其他 Host。修复长设备名导致 Host 重启时无法加载信任记录的问题。
- **Host 与登录** · 无界面 Host 可以在保留设备身份的情况下重新授权。扫码配对完成后，设置页会立即刷新登录状态。修复并发登录导致新凭据失效、退出后旧登录请求又恢复授权的问题。
- **桌面体验** · 启动时减少重复的状态查询。桌面新增任务通知，跳转失败时仍保留未读状态。Windows 启动通过 npm 安装的原生 Codex 时不再弹出终端窗口。
- **第三方插件授权** · 在 Host 的 Remote 设置中按插件查看和授权已核实的 RPC 方法。插件新增方法后需要再次授权。手动白名单移至「高级设置」，并附有[只读示例插件](https://github.com/liguobao/ds-harness-remote/tree/main/examples/dsh-rpc-demo)。修复编辑白名单时可能重新启用已停用授权的问题。
- **蜂窝模式设置** · 成员名称和主机名分两行显示，右侧的权限菜单会随窗口变窄。本机 Agent 可切换权限，其他主机的成员只读。若无法确认能恢复原权限，系统会停用「全部放行」。并发保存设置时，各项改动不会再互相覆盖。
- **DSH Go 蜂巢（实验性）** · 支持单聊、群聊、分派任务和恢复 Codex、ACP 会话。修复跨模型提供商和旧版 Antigravity 历史遗漏。移除成员或删除群会保留后端原始会话。建群期间删除该群，不再误报创建成功。
- **蜂巢群发** · DSH Go 可分阶段加载 Agent 列表。在同一台 Host 上，Harness 加载技能目录后，DSH 和 Codex 仍可继续接收下一轮群发。
- **蜂巢任务** · 回复出错、被截断或成员中途移除时，任务可重新分派。停止任务后，迟到的回复不会写入后续对话。旧请求超时也不会中断同一成员的新任务。
- **macOS 直连** · 桌面自带的 Node 无法加载原生 WebRTC 时，插件会继续检查 Homebrew、nvm 和 fnm 等位置的独立 Node。若仍需回退到 werift，日志会说明原因。修正部分 Tailscale 子网路由被误标为局域网直连的问题。
- **连接与模型共享** · 改善共享模型集中返回大量内容时的流式输出。ICE 配置为空或仅指定 TURN 时，不再自动使用内置的 Google STUN 服务。

### English

#### Android and iOS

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
- **Scrolling and connections** · Android keeps your place more reliably when switching chats or resizing the message list. Both platforms recover more reliably after network changes, limit background retries and switch from relay to a direct connection when possible.

#### HarmonyOS

- **DS-Bot and queues** · Open direct and group chats with history and streaming replies. Bots accept text only, and read-only Hosts disable sending. In regular chats, queued messages appear above the composer. Once the Host confirms them, send them early or remove them.
- **Reading and composing** · Quote selected text, collapse quotes, read Markdown tables, copy entire code blocks and follow Host file links to a specific line. Reasoning starts collapsed. Take a photo from the composer or upload files on supported Hosts.
- **Workspaces and activity** · Start a chat from a workspace group, long-press to copy its full path, and search or filter the activity timeline by category. Fixed stale Agent and DS-Bot selection indicators, outdated workspace groups and duplicate images after sending.
- **Switching chats** · Switching conversations clears pending images. Bot send restrictions survive navigation and reconnects. Slash commands no longer appear in the prompt queue.
- **Sending and retrying** · Drafts and quotes stay in place until the Bot confirms receipt. In regular chats, retry or discard failed messages individually. A retry keeps the original text, images and send mode. Messages acknowledged by the Host leave the list. The list clears when you disconnect.
- **Image order** · Repeated images keep their original positions. Images from a previous account, Host or conversation no longer appear in the current chat.

#### Agents, Hosts and devices

- **Agents** · Chat with GitHub Copilot CLI using text. Resume Antigravity sessions, fork from a message and follow live status. Android and iOS now show Codex workspace sessions and history across providers. Attach long screenshots, view subagents and navigate between parent and child sessions. Inbox items and notifications include subagent task names.
- **Self-hosting and devices** · QR pairing requires at least one device already registered to the operator’s account. To restore a revoked pairing, scan and confirm again. Signing in alone leaves the pairing revoked. Retrying a revoked pairing leaves other Host connections intact. Fixed a startup failure when loading trusted devices with long names.
- **Hosts and sign-in** · Reauthorize a headless Host without replacing its identity. Settings refresh as soon as QR pairing completes. Concurrent logins no longer invalidate fresh credentials, and a pending login cannot sign you back in after you sign out.
- **Desktop** · Startup makes fewer duplicate status requests. Task notifications stay unread if navigation fails. On Windows, starting the native Codex binary installed via npm no longer opens a terminal window.
- **Third-party plugin permissions** · Review and authorize verified RPC methods by plugin in the Host’s Remote settings. New methods require fresh approval. The manual allowlist is under Advanced settings. A [read-only sample plugin](https://github.com/liguobao/ds-harness-remote/tree/main/examples/dsh-rpc-demo) is available. Editing the allowlist no longer reactivates disabled grants.
- **Hive settings** · Each member’s name appears above their Host, with a compact permissions menu that fits narrow windows. You can change permissions for local agents. Members on other Hosts are read-only. Hive disables approval bypass if it cannot restore the previous mode. Concurrent settings changes no longer overwrite one another.
- **DSH Go Hive (experimental)** · Chat with individual agents or groups, assign tasks and resume Codex and ACP sessions. History now includes other Codex providers and older Antigravity sessions. Removing a member or deleting a group preserves the original backend sessions. Deleting a group during setup no longer produces a false success message.
- **Hive broadcasts** · Hosts now accept DSH Go’s requests to load the agent list in stages. On the same Host, DSH and Codex can both receive the next broadcast after Harness loads the skill catalog.
- **Hive tasks** · Reassign tasks after errors, truncated replies or member removal. Late replies to stopped tasks stay out of later conversations. An earlier request timing out no longer interrupts the same member’s next task.
- **Direct connections on macOS** · If the bundled Node runtime cannot load native WebRTC, the plugin also checks standalone Node installations from Homebrew, nvm and fnm. Logs explain any fallback to werift. Some Tailscale subnet routes previously labeled as LAN now appear as P2P.
- **Connections and model sharing** · Shared models handle bursts of streamed output more reliably. Empty or TURN-only ICE configurations no longer fall back to the built-in Google STUN service.

### 已知限制 / Known limitation

**蜂巢跨主机协作** · 两台 Remote Host 开启蜂巢并分别配置访客密钥和本机工作区后，两边的成员都能响应群发、点名和手动派单。仅开启手机上的设备互通可以发现成员，无法授权访客执行任务。

**Hive across Hosts** · Enable Hive on both Remote Hosts and configure a shared guest key and a local workspace on each. Agents on both Hosts can then respond to broadcasts, mentions and task assignments. Device discovery alone does not grant permission to run guest tasks.

### 升级说明 / Upgrade notes

升级 Host 前请停止所有 Harness 进程并备份配置和凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。鸿蒙旧版草稿缺少归属信息，升级后保留在本地但不会自动填入会话。请在升级前保存所需内容。

Stop all Harness processes and back up profiles and credentials before upgrading the Host. Use the original signing certificate for HarmonyOS updates. Save any drafts you need before upgrading. Older HarmonyOS drafts remain on the device but cannot be restored automatically because they lack ownership information.

### 鸣谢 / Acknowledgments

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

## 0.6.11 — 2026-12-13

Android versionCode **79** · iOS buildNumber floor **79** · HarmonyOS versionCode **1000230**

### 中文

- **会话搜索与 Timeline** · Android 和 iOS 的侧栏可以同时搜索会话标题和 Host 上的消息正文。向上滚动可加载更早的消息。新增只读 Harness Timeline，按最近更新查看任务树和报告，并自动展开到当前选中的任务。
- **文件与通知** · Android 和 iOS 在文件查看器中显示下载和保存进度，任务通知与实时活动显示会话标题。iOS 可将 Host 上的图片保存到「照片」、将文件导出到「文件」，并支持预览 HEIC 和 HEIF 静态图片。
- **离线文件** · Android 和 iOS 在空间允许时加密缓存已保存的文件，离线也能重新打开。Android 会核对已导出的副本，避免重复下载。工作区原件和 Office 预览 PDF 支持按网络限额分块传输。
- **网关与自部署** · Host、桌面端和移动端使用所配 Server 返回的普通或 Pro 网关地址，支持自定义域名和端口。独立 CLI 可通过 `DSH_REMOTE_SERVER` 指定账号站点。
- **工具调用** · Android 和 iOS 的工具卡片会显示执行进度和结果，点开可查看详情。命令预览优先显示工具提供的用途说明，方便判断这一步在做什么。
- **Codex 与 ACP** · 实时回复和历史记录都能显示图片。修复 Codex 工作区图片预览重叠或重复的问题。新建 Codex 会话后，即使还没发送第一条消息，也可以在同一连接内切换到其他会话再切回来。重新打开 ACP 会话时，首条提示和历史消息不再重复追加到末尾。
- **对话与侧栏** · 修复 Android 长对话上翻跳动和 iOS 处理含图片的 Codex 消息时可能崩溃的问题。轨迹记录显示日期，桌面侧栏默认使用简洁入口。
- **鸿蒙** · 新建会话时可选择工作区。对话中可直接查看 Host 本地图片，点击文件卡片可在应用内预览文件。新增后台通知，修复图片读取卡住和通知清除后再次出现的问题。
- **会话恢复** · 修复 Codex 历史记录与实时消息重叠时重复显示、ACP 分页加载时事件乱序，以及切换账号后旧的登录或刷新请求覆盖新状态的问题。
- **连接稳定性** · 修复多会话同时加载列表时中继连接断开的问题。客户端会分别记住各条线路的回退状态，减少直连不稳定时反复重连。在不使用 glibc 的 Linux 系统上，或原生 WebRTC 子进程崩溃后，插件会回退到 werift。
- **Host 与终端** · 适配 DeepSeek Harness 0.3 的设备中心和用户子代理中断操作。修复撤销设备信任与重连同时发生时的权限检查，统一 Codex 和工作区文件读取的路径限制，并修复终端退出和 WebSocket 预览关闭后资源未释放的问题。
- **独立 P2P SDK** · [ds-harness-remote-p2p](https://github.com/liguobao/ds-harness-remote/tree/v0.6.11/packages/p2p) 让浏览器和 Node.js 使用同一把 `pairKey` 配对，按序收发文本和二进制消息。可使用共享信令服务或自部署信令服务。独立 SDK 仅支持 STUN 直连，不提供 TURN 或服务器中继。

### English

- **Session search and Timeline** · On Android and iOS, search session titles and message text on the Host from the sidebar. Scroll up to load older messages. The new read-only Harness Timeline shows recent task trees and reports first and expands the path to the selected task.
- **Files and notifications** · The Android and iOS file viewer shows download and save progress. Android task notifications and iOS Live Activities show conversation titles. On iOS, save images from the Host to Photos, export files to Files, and preview HEIC and HEIF stills.
- **Offline files** · Android and iOS keep encrypted copies of saved files for offline use when space permits. Android checks existing exports to avoid repeat downloads. Workspace originals and Office PDF previews transfer in chunks within the current network limit.
- **Gateway discovery** · The Host, desktop client and mobile apps use the configured Server’s standard and Pro gateway addresses, including custom domains and ports. Set `DSH_REMOTE_SERVER` to select the account server for the standalone CLI.
- **Tool calls** · On Android and iOS, tool cards show progress and results. Tap a card for details. Command previews show the tool’s description first when available, so you can see what the command is meant to do.
- **Codex and ACP** · Images now appear in live replies and conversation history. Fixed overlapping and duplicate Codex workspace image previews. You can switch away from a new Codex conversation before sending the first message and return to it on the same connection. Reopening an ACP conversation no longer appends duplicate copies of the first prompt or earlier messages.
- **Chat and sidebar** · Fixed scroll jumps in long Android conversations and a potential iOS crash on Codex messages with images. Trajectory entries show dates, and the desktop sidebar defaults to compact mode.
- **HarmonyOS** · Choose a workspace when starting a conversation, view Host images inline, and tap file cards for in-app previews. Background notifications are now available. Fixed stalled image reads and notifications reappearing after dismissal.
- **Session recovery** · Fixed duplicate Codex messages where history overlapped with live updates, out-of-order ACP events across pages, and stale login or refresh responses overwriting state after an account switch.
- **Connection reliability** · Fixed relay disconnects when several sessions load their lists at once. Clients now track fallback separately for each route to avoid repeated reconnects on unstable direct connections. The plugin falls back to werift on Linux systems without glibc or if the native WebRTC helper crashes.
- **Host and terminal** · Added support for the DeepSeek Harness 0.3 device hub and interrupting user subagents. Fixed trust checks during concurrent revocation and reconnection, applied consistent path restrictions to Codex and workspace reads, and fixed resource leaks after terminal exit and WebSocket preview shutdown.
- **Standalone P2P SDK** · [ds-harness-remote-p2p](https://github.com/liguobao/ds-harness-remote/tree/v0.6.11/packages/p2p) pairs browser and Node.js peers with a shared `pairKey` for ordered text and binary messages. Use shared or self-hosted signaling. The standalone SDK supports direct connections via STUN only, with no TURN or server relay.

### 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Sign the HarmonyOS HAP with the original certificate to update an existing installation.

### 鸣谢 / Acknowledgments

感谢每一位提交代码、审阅 PR、报告问题和参与测试的贡献者。特别感谢 @xuezhi123go 报告 Linux 上 WebRTC 重连后线程未释放的问题（#872）。

Thank you to everyone who contributed code, reviewed pull requests, reported issues, or tested this release. Special thanks to @xuezhi123go for reporting that WebRTC threads remained active after reconnects on Linux (#872).

- **Timeline、会话与连接恢复 / Timeline, sessions, and connection recovery** · @gcnyin (#940, #943, #944, #952, #953)、@onesmash (#939)、@vccddd (#682, #770)、@luojiyin1987 (#899)
- **Host、终端与移动端 / Host, terminal, and mobile** · @louqingjie (#941)、@dreamfarer-space (#909–#915, #925–#931, #947)、@KouzakiUmi (#918)、@ccch1mneyyy (#920)、@chengxuyuanXie (#810, #948)
- **安装器、P2P 与移动端 / Installer, P2P, and mobile** · @sailtrack410 (#772)、@liguobao (#921–#924, #932, #934–#936, #950)

## 0.6.10 — 2026-12-11

Android versionCode **78** · iOS buildNumber floor **78** · HarmonyOS versionCode **1000229**

### 中文

- **跨设备模型共享** · 在 Remote 插件详情页选择要共享的模型和显示名称。另一台已通过 Remote 鉴权的设备开启借用后，可在模型选择器的「Remote Host」下使用这些模型。请求由共享设备发出并使用其账号额度，模型服务商凭据留在共享设备上。 [使用说明](https://github.com/liguobao/ds-harness-remote/blob/v0.6.10/docs/model-sharing.md)
- **按轮审查代码变更** · 在移动端查看某一轮对话产生的 Git Diff，也可以切回整个工作区的变更。支持选中代码行、跨文件保存批注草稿，再一次性提交审查意见。
- **Codex、Kimi Code 与 DS-Bot** · Host 和移动端支持 Codex Goals。缺少 Kimi Code CLI 时，Host 可通过 npm 安装。DS-Bot 适配 v0.4.6 的接口，支持排队消息引导和委派状态，并修复收件箱重复事项及运行状态更新。
- **ACP 会话与审批** · 空闲会话会被回收，避免达到上限后无法继续使用。修复了已关闭的流仍占用会话、短暂断线后待处理审批丢失、后端重启后选错工作区，以及 Pi 等后端的工具调用历史丢失名称和参数的问题。Antigravity 在移动端合并流式更新并显示后端错误。
- **工作区与文件** · 工作区目录和会话树加载更快，已归档的 Harness 会话按需加载。修复 ACP 和 Codex 的工作区文本预览分页，支持流式下载大文件，并修复了 Full Access 会话内合法下载被拒绝的问题。
- **移动端对话与界面** · Android 可从系统分享菜单将内容送入对话输入框。全屏图片支持双指缩放、平移和长按保存。聊天与文件预览支持原生文本选择和完整内容复制。移动端会话详情新增 Token 用量和上下文窗口信息，iPad 宽屏优化了侧栏和双栏设置。修复了长文本删除时的输入框抖动和文本闪回、聊天滚动闪烁，以及待答卡片难以提交的问题。
- **连接与 Host 兼容性** · 改进多 Host 并行连接、WebRTC 直连回落和错误诊断。原生 WebRTC 默认在独立子进程中运行，解决了插件热更新时的崩溃。鸿蒙可选择自动、优先 TURN 或仅服务器中继。修复令牌被吊销后重新配对丢失新凭据的问题。Host 支持 DeepSeek Harness 0.2.3-alpha.4 和 0.3 系列运行时。修复远程 `/compact` 被中继层 60 秒超时提前中断的问题。
- **Remote Tools 与 DSH Web** · 设置页显示 Remote Tools 数量和字符开销，关闭 Remote Tools 后会从 @ 候选中移除远程主机。DSH Web 可打开 Host 授权的 Web 服务，并修复了移动端页面顶部的重复留白。
- **性能与重构** · 拆分 Host RPC、Codex 后端处理器和移动端导航、收件箱、消息发送、DS-Bot 设置等模块。优化 ACP 会话缓存、Antigravity 历史读取和流式 Markdown 渲染，并补充架构契约与打包校验。

### English

- **Cross-device model sharing** · Choose which models to share and set their display names in the Remote plugin settings. Another authenticated Remote device can enable borrowing and find the models under **Remote Host** in the model picker. Requests use the sharing device’s account quota, and provider credentials stay on that device. [Setup guide](https://github.com/liguobao/ds-harness-remote/blob/v0.6.10/docs/model-sharing.md)
- **Review changes by turn** · View the Git diff for a single conversation turn or switch to the full workspace diff. Select code lines, draft comments across files, and submit the review together.
- **Codex, Kimi Code, and DS-Bot** · Codex Goals are supported on the Host and mobile clients. The Host can install the Kimi Code CLI through npm when it is missing. DS-Bot supports the v0.4.6 endpoints, queued-message steering, and delegation status, with fixes for duplicate inbox items and live-state updates.
- **ACP sessions and approvals** · Idle sessions are reclaimed so reaching the session limit no longer prevents further work. Fixes cover closed streams retaining ownership, approvals lost after brief disconnects, backend restarts opening the wrong workspace, and tool-call history losing names and arguments. On mobile, Antigravity batches streaming updates and shows backend errors.
- **Workspaces and files** · Workspace directories and session trees load faster, and archived Harness sessions load on demand. ACP and Codex text preview pagination has been fixed. Large downloads can stream, and authorized downloads now respect Full Access sessions.
- **Mobile chat and layout** · Android can send content from the system share sheet to the chat composer. Full-screen images support pinch-to-zoom, pan, and long-press saving. Chat and file previews support native text selection and copying full content. Session details show token usage and context-window information, and the iPad sidebar and two-pane settings make better use of wide screens. Fixes cover long-text deletion glitches, chat scroll flicker, and difficulty submitting answers.
- **Connections and Host compatibility** · Improved parallel connections across Hosts, WebRTC fallback, and diagnostics. Native WebRTC runs in a separate process by default to fix crashes during plugin hot updates. HarmonyOS offers automatic, TURN-first, and server-relay-only modes. Re-pairing after token revocation now keeps the new credentials. The Host supports DeepSeek Harness 0.2.3-alpha.4 and 0.3 runtimes. Remote `/compact` is no longer interrupted by the relay layer’s 60-second timeout.
- **Remote Tools and DSH Web** · Settings show the Remote Tools count and character cost. Disabling Remote Tools removes remote Hosts from @ suggestions. DSH Web can open authorized Host web services, and the extra top inset on mobile has been fixed.
- **Performance and refactoring** · Split Host RPC, Codex handlers, and mobile navigation, inbox, message dispatch, and DS-Bot settings into smaller modules. Improved ACP session caching, Antigravity history reads, and streaming Markdown rendering. Added architecture and packaging checks.

### 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Sign the HarmonyOS HAP with the original certificate to update an existing installation.

### 鸣谢 / Acknowledgments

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

## 0.6.9 — 2026-12-01

Android versionCode **77** · iOS buildNumber floor **77** · HarmonyOS versionCode **1000228**

### 中文

- **智能体协作** · 手机上可以开关远程 Host 的智能体团队协作。DS-Bot 适配 0.4.1，支持交互卡片、侧边对话、后台任务和统一收件箱。
- **工作区与文件** · 可输入远程路径、浏览目录并新建文件夹。安装了 `git-worktree` 插件的 Host 可为已注册的 Git 仓库创建工作树。Codex 项目支持重命名、排序和移除。智能体交付的文件会直接显示在聊天中。
- **ACP 与 Codex** · 新增 Kimi Code 后端。两端插件升级后，Remote Agent Tools 可在 ACP 工作区创建会话、发送文字任务、等待结果和分页读取历史。ACP 长会话历史加载更快，会话名称保存在 Host 上。Codex 回到前台或重连后会补齐已完成的回复，并修复了从指定回复创建分支时选错轮次的问题。
- **移动端会话** · 刷新后保留置顶会话和已处理的审批结果，跨智能体移交时，交接卡片默认展开，方便直接查看来源和上下文。刚发送消息时可避免误触停止。修复了自动化任务的暂停、筛选和定时规则编辑问题。
- **登录与外观** · Android 和 iOS 支持在同一部手机上用 QQ 登录，可隐藏离线主机。外观设置提供 10 种配色，默认靛蓝。聊天排版可用一组预设统一调整字号、行距和字距。Android 任务胶囊显示会话标题，iOS 修复了归档会话闪退和切换 DS-Bot 会话后屏幕变暗的问题。
- **连接与传输** · 桌面和移动客户端会自动查找目标 Host 的网关，网关变更后可重新选路。直连与中继切换更可靠，会员经中继上传单个文件的上限提高至 100 MiB，大型工作区文件可分块下载。
- **Host 与兼容性** · 适配 DeepSeek Harness 0.2.3-alpha.3。修复 DSH Go 重置配对后的登录、Windows 离线重连和 Linux musl 环境下的 WebRTC 崩溃。此版本移除了 VS Code 扩展。

### English

- **Agent collaboration** · Toggle agent teams on a remote Host from your phone. DS-Bot 0.4.1 brings interactive cards, side chats, background tasks, and a unified inbox.
- **Workspaces and files** · Enter a remote path, browse directories, or create a folder in the workspace picker. Hosts with the `git-worktree` plugin can create worktrees for registered Git repositories. Codex projects can be renamed, reordered, or removed. Files presented by an agent appear directly in chat.
- **ACP and Codex** · Kimi Code is now a built-in backend. With both plugins updated, Remote Agent Tools can create ACP sessions, send text prompts, wait for results, and page through conversation history. Long ACP conversations load faster, and the Host remembers their names. Codex fills in finished replies when you return or reconnect. Forking from a specific reply now uses the correct turn.
- **Mobile conversations** · Pinned sessions and approval decisions survive a refresh. Agent handoff cards open expanded so you can read the source and context immediately. A short delay after sending prevents accidental stops. Pausing and filtering automations and editing their schedules now work correctly.
- **Sign-in and appearance** · Android and iOS support same-device QQ sign-in and hiding offline Hosts. Choose from 10 color palettes (indigo by default) and use a chat typography preset to adjust text size, line height, and letter spacing together. Android task capsules show the conversation title. On iOS, fixes address crashes when archiving chats and screen dimming after switching DS-Bot sessions.
- **Connections and transfers** · Desktop and mobile clients discover the target Host’s gateway and can find it again after a route change. Switching between direct and relay connections is more reliable. Members can upload up to 100 MiB per file over the relay, and large workspace files can download in chunks.
- **Host compatibility** · Added support for DeepSeek Harness 0.2.3-alpha.3. Fixes cover sign-in after a DSH Go pairing reset, offline recovery on Windows, and WebRTC crashes on musl-based Linux systems. This release removes the VS Code extension.

### 贡献者 / Contributors

感谢 / Thanks to @abworks-dev, @corejetuo924762, @dreamfarer-space, @Fei2411, @gcnyin, @gongfpp, @kimmywork, @liguobao, @ljqwstc, @luojiyin1987, @neumyor, @smith, @vccddd.

## 0.6.8

Android versionCode **76** · iOS buildNumber floor **76** · HarmonyOS versionCode **1000227**

### 中文

- **会话接力与代码审查** · 在手机上可把当前会话交给另一个智能体继续处理。Codex 支持从完整会话或指定轮次创建分支。审查工作区 Git diff 时，可选中具体改动让智能体返工。文件卡片支持打开 officeKit 文档预览，PDF 可全屏连续阅读。
- **待处理收件箱** · 集中查看待审批、待回答和已完成未读的会话。Codex 和 ACP 可在短暂断线时保留审批请求。
- **实时任务** · Android 任务通知可显示当前阶段、运行时长和并行任务数，连接通知可显示当前主机和工作区。iOS 锁屏实时活动与灵动岛可显示任务阶段、计时和待处理数量，点按即可打开收件箱。
- **移动端会话** · 从会话顶栏可将会话加入工作区，也可搜索当前对话并跳转到匹配内容。抽屉和会话切换更流畅，超长用户消息支持分页阅读。切换会话时会取消旧的 ACP 历史读取，其他设备占用实时流时仍可打开历史。改善 OpenCode 长会话加载和 Antigravity 交互，并修复语音转写超时过短的问题。
- **Host 与连接** · 通过 npm 安装的 Host 可在缺少可选 Connection 包时加载。适配 DSH 0.2.3 预发布版，修复控制路由不可用时的文件上传回退。连接异常后避免重复执行写操作。重置 Host 身份也会清除旧配对策略，并提示重启 DSH。Android 加速接收消息的解密，iOS 接入原生 CryptoKit 加解密。
- **设备与客户端** · 自部署 Server 支持从账号设备列表撤销设备。移动端可从会员入口查看套餐，DSH Web 页脚可关闭。
- **鸿蒙** · 改进会话顶栏和文档预览。在支持 Git 审查的 Host 上，可查看工作区文件状态和差异。切换服务器时若无法清除旧凭据，客户端会保留原服务器地址。升级会移除旧版保存的明文账号令牌，能确认归属的当前登录会保留，其余情况需重新登录。

### English

- **Agent handoff and code review** · Pass a conversation’s context to another agent from your phone. In Codex, fork the entire conversation or branch from a specific turn. Review workspace Git diffs and select specific changes for the agent to rework. Open officeKit document previews from file cards and scroll through PDFs in full screen.
- **Attention inbox** · Find pending approvals, unanswered questions, and completed sessions with unread updates in one place. Codex and ACP can keep approval requests pending across brief disconnects.
- **Live tasks** · Android task notifications show the current phase, elapsed time, and number of concurrent tasks. Connection notifications can show the current Host and workspace. On iOS, Live Activities show task phases, timers, and pending counts on the Lock Screen and Dynamic Island. Tap to open the inbox.
- **Mobile conversations** · Use the chat header to add a conversation to a workspace or search the conversation and jump to a match. Switching sessions and opening the drawer are smoother. Read long user messages in pages. Switching sessions cancels the previous ACP history request, and history remains accessible when another device owns the live stream. This release also improves long OpenCode sessions and Antigravity interactions and gives speech transcription more time to finish.
- **Host and connections** · The npm-installed Host now loads when the optional Connection package is absent. The Host supports DSH 0.2.3 prereleases and falls back to local file uploads when the control route is unavailable. Connection failures no longer cause the gateway to replay writes. Resetting the Host identity also clears its old pairing policy and prompts you to restart DSH. Android accelerates incoming message decryption, and iOS uses native CryptoKit encryption and decryption.
- **Devices and clients** · Revoke a device from the self-hosted Server’s account device list, open membership plans from mobile, and dismiss the DSH Web footer.
- **HarmonyOS** · Improved chat header controls and document previews. View changed files and diffs on Hosts that support Git review. If the app cannot clear the previous credentials, it keeps the existing server address. Upgrading removes account tokens saved in plaintext by older releases. Your current account stays signed in when the app can verify which server and account own the credentials. Otherwise, sign in again.

### 贡献者 / Contributors

感谢 / Thanks to [@dreamfarer-space](https://github.com/dreamfarer-space), [@gcnyin](https://github.com/gcnyin), [@vccddd](https://github.com/vccddd), [@abworks-dev](https://github.com/abworks-dev), [@abd1rahmane](https://github.com/abd1rahmane), [@gongfpp](https://github.com/gongfpp), [@xy2404907917-ship-it](https://github.com/xy2404907917-ship-it), [@chenjianli1994](https://github.com/chenjianli1994), [@liguobao](https://github.com/liguobao)。

## 0.6.7

Android versionCode **75** · iOS buildNumber floor **75**

### 中文

- **DSH Web** · 可从主机详情经局域网打开主机上的 DSH Web，支持经验证的同链路 IPv6。Host 找不到可用的本机监听地址时，支持隧道的客户端可继续通过隧道打开。隧道的 WebSocket 单帧上限提高到 16 MiB。
- **登录与移动端** · 密码登录支持输入二次验证码或恢复码。Android 和 iOS 改善了平板抽屉、弹窗和 Antigravity 的权限选项、历史图片回放及命令菜单。
- **会话与连接** · Codex 会话重连后可恢复消息流并补齐截断的回复，Host 更可靠地清理 Codex 后台进程。Desktop 支持预览消息中的文件附件。自部署 Server 在计划停机时可避免将正常断开报为连接失败。
- **鸿蒙** · 更新登录、主机列表和会话页面，使常用操作与 Android 更一致。

### English

- **DSH Web** · Open the Host’s DSH Web from Host details over the LAN, including verified same-link IPv6. If the Host has no usable local listening address, clients with tunnel support can open it through the tunnel. The tunnel now supports WebSocket frames up to 16 MiB.
- **Sign-in and mobile** · Password sign-in accepts two-factor verification and recovery codes. Android and iOS improve tablet drawers and dialogs, along with Antigravity permission choices, historical image rendering, and command menus.
- **Sessions and connections** · Codex sessions resume streaming and recover truncated replies after reconnecting. The Host cleans up Codex background processes more reliably. Desktop can preview files attached to messages. Self-hosted Servers avoid reporting normal disconnects during planned shutdowns as connection failures.
- **HarmonyOS** · Updated sign-in, Host list, and conversation screens bring common workflows closer to Android.

### 贡献者 / Contributors

感谢本版贡献者及参与反馈和验证的朋友。Thanks to everyone who contributed changes, reported issues, or helped verify this release.

- 平板布局与 Antigravity 修复 / Tablet layouts and Antigravity fixes · [@gcnyin](https://github.com/gcnyin)
- Codex、移动端与贡献指南 / Codex, mobile fixes, and contributor guides · [@dreamfarer-space](https://github.com/dreamfarer-space)
- WebSocket 帧上限与 DSH Web 测试 / WebSocket frame limits and DSH Web tests · [@vccddd](https://github.com/vccddd)
- 自部署 Server 停机处理 / Self-hosted Server shutdown handling · [@luojiyin1987](https://github.com/luojiyin1987)
- DSH Web、登录与 Desktop 附件 / DSH Web, sign-in, and Desktop attachments · [@liguobao](https://github.com/liguobao)

## 0.6.6 — 2026-11-20

Android versionCode 74 · iOS buildNumber floor 74

### 中文

- **iOS 与鸿蒙** · iOS 客户端代码已开源，与 Android 共享会话和消息功能，支持 iPad。原生鸿蒙客户端已合入主分支，支持 WebRTC 与加密中继、会话历史、流式消息和工作区浏览。
- **移动端** · Android 和 iOS 可从主机详情试用主机上的原生 DSH Web，需同步升级 Remote Host，且服务器已启用该功能。会话忙碌时可排队发送或插话，也可以将已排队的消息插入当前对话。Android、iOS 和鸿蒙的设置页可查看会员状态，并改善主机列表、新建对话和 PDF 阅读体验。
- **远程连接** · 移动端恢复直连优先，Android 和 iOS 可查看当前中继节点。改善 WebRTC 与中继切换，无 TURN 的自建服务可更快回落到中继。Desktop 可在支持的 Gateway 上并行准备直连和备用 TURN，Host 可尝试通过公网 IPv6 或 Tailscale IPv4 直连。
- **ACP 与 Codex** · 支持接入自定义 stdio ACP 后端，扩展模式和权限选项。Antigravity 优先使用原生 ACP，保留旧适配器作为回退。改善 ACP 长会话历史、工作区文件引用和 Windows 上的后端启动，恢复 Claude ACP 一键安装。Codex 重连后可补齐流式回复，思考过程可折叠查看。
- **Harness 与 Desktop** · 适配 DSH Desktop 0.2.2-rc.5，远程终端列表实时更新，原生工作区可按文件名或路径搜索。新增跨机器复制会话历史的 Host API，供客户端接入。对齐 DS-Bot 0.3.8 远程操作，并支持 Host 启用的官方思考过程翻译插件。
- **稳定性** · 修复移动端会话列表冷启动崩溃、草稿恢复、截图上传、ACP 图片预览和流式回复重复显示。改善长会话历史加载并隐藏废弃空白会话，修复远程压缩取消或超时后阻塞后续请求，以及配对 Host 退出授权后无法登录的问题。

### English

- **iOS and HarmonyOS** · The iOS client is open source, shares session and messaging features with Android, and supports iPad. The native HarmonyOS client is now on the main branch, with WebRTC, encrypted Relay, session history, streaming, and workspace browsing.
- **Mobile** · Android and iOS can try the Host’s native DSH Web from Host details. This requires an updated Remote Host and a Server with DSH Web enabled. Queue messages during a busy session or use a new or queued message to steer the active turn. Android, iOS, and HarmonyOS show membership status in Settings and improve the Host list, new conversation flow, and PDF viewer.
- **Remote connections** · Mobile clients prefer direct connections again. Android and iOS show the active Relay node. Switching between WebRTC and Relay is more reliable, and self-hosted Servers without TURN fall back to Relay sooner. On supported Gateways, Desktop prepares direct and standby TURN connections in parallel. Hosts can attempt direct connections over public IPv6 or Tailscale IPv4.
- **ACP and Codex** · Register custom stdio ACP backends and use expanded mode and permission controls. Antigravity prefers native ACP with the legacy adapter as a fallback. This release improves long ACP session history, workspace file mentions, and backend startup on Windows, and restores one-click Claude ACP installation. Codex fills in missing streamed updates after reconnecting and displays reasoning in collapsible blocks.
- **Harness and Desktop** · Support DSH Desktop 0.2.2-rc.5 with live remote terminal lists and file search by name or path in native workspaces. New Host APIs let clients integrate cross-machine session history copying. Remote operations align with DS-Bot 0.3.8, and Remote supports the official reasoning translation plugin when enabled on the Host.
- **Reliability** · Fix a mobile session-list crash on cold start, draft recovery, screenshot uploads, ACP image previews, and duplicate streamed replies. Improve long-session history loading and hide abandoned blank sessions. Fix remote compaction requests getting stuck after cancellation or timeout, and restore Host sign-in after logging out of device pairing.

### 贡献者 / Contributors

感谢 / Thanks to [@vccddd](https://github.com/vccddd), [@Mangoman2008](https://github.com/Mangoman2008), [@PYH0809](https://github.com/PYH0809), [@dreamfarer-space](https://github.com/dreamfarer-space), [@AIchanKimi](https://github.com/AIchanKimi), [@luojiyin1987](https://github.com/luojiyin1987), [@gcnyin](https://github.com/gcnyin), [@greatcorrectandglory](https://github.com/greatcorrectandglory), [@liguobao](https://github.com/liguobao)，以及所有提交问题、协助复现和参与验证的朋友。

特别感谢 @vccddd 推进 iOS 与共享应用代码，@Mangoman2008 实现鸿蒙客户端，@PYH0809 改进传输升级与历史投影；也感谢其他贡献者对 ACP、Codex、上传与 Android 体验的持续修复。

## 0.6.5 — 2026-11-15

Android build 72.

### English

- Fix prompt-image uploads from Harness Desktop and embedded IDE clients: upload to the selected Remote Host and retain official Session attachment receipts. Large images use the existing chunked encrypted transport; acceptance follows Host image limits.
- Forward ordinary file uploads from HTTP and IDE RPC carriers, preserve Session file receipts in prompts and supported commands, and add a file/image picker to the standalone VS Code extension.
- Support tracked asynchronous compaction, including recovery after reconnect and lifecycle-confirmed cancellation, without extending ordinary RPC deadlines.
- Android: introduce coherent sheet and screen transitions with reduced-motion support.
- Preserve DS Bot group replies in compact history while bounding projected payloads.
- Align Host routes with DS-Bot 0.3.6; restore complete group replies after partial live caches and App restarts, and keep Bot forms usable with the keyboard and in short windows.
- Keep Android Agent drafts editable offline, without sending or clearing them before reconnect. Improve drawer navigation, blank-conversation reuse, confirmation dialogs, chat appearance and code highlighting; add Russian, Ukrainian and DS-Bot settings translations.
- Restore Android photo capture and support video/binary file selection. Accelerate eligible LAN binary uploads of at least 1 MiB through a separately authenticated Noise/TCP WebSocket, retaining existing paths elsewhere and never replaying started uploads.
- Recover credential refresh and interrupted storage migration with a cross-process V2 queue; stop all Harness processes before upgrading or downgrading. See [integration and downgrade guidance](plugin-integration.md).
- Fix Host control/Relay WebSocket Origin handling under dsh web; retain browser Origin checks. Add Host debug-log storage and an expandable settings drawer.
- Update an npm-installed Remote from the local Desktop dialog when supported; GitHub/local installs retain the release link, and remote peers still cannot replace their owning Remote plugin.
- Add the standalone, matching-version `ds-harness-remote-tui` bundle for Harness 0.2.2-rc.1. Real dsh-TUI 0.20.1 / Android 72 core cross-device acceptance passed on haru.
- Accept valid absolute file paths through the trusted workspace alias while rejecting traversal and internal symlinks. Fix macOS temporary-path normalization in packed-runtime verification.
- Keep TUI npm publishing failures from blocking subsequent GitHub Release / APK publication. Verify the final release with workspace production builds/checks/tests and packed GitHub/npm WebRTC fallback smokes.


### 中文

- 修复 Harness Desktop 和内嵌 IDE 的图片上传：图片发送到选中的 Remote Host，保留官方 Session 附件凭证。大图复用加密分块传输，实际接受范围由 Host 图片配置决定。
- 支持 HTTP 与 IDE RPC 的普通文件上传，在消息和受支持命令中保留 Session 文件凭证；独立 VS Code 扩展支持选择文件或图片。
- 支持可追踪的异步压缩、断线恢复和经生命周期确认的取消，普通 RPC 超时保持不变。
- Android：为 Sheet 和页面切换增加连续过渡，支持系统减少动态效果设置。
- 保留压缩历史中的 DS Bot 群聊回复，同时限制投影载荷大小。
- Host 路由对齐 DS-Bot 0.3.6；修复部分实时缓存覆盖完整群聊回复、重启后漏回复，以及 Bot 表单键盘遮挡和短窗口布局。
- Android 离线仍可编辑 Agent 草稿，恢复连接前不发送、不清空。改进抽屉导航、空会话复用、确认弹窗、聊天排版配色和代码高亮；补充俄语、乌克兰语及 DS-Bot 设置翻译。
- 恢复 Android 拍照入口，支持选择视频和二进制文件；至少 1 MiB 的合适 LAN 二进制上传可通过独立认证的 Noise/TCP WebSocket 加速，其他场景保持原路径，已开始的上传不换通道重放。
- 使用跨进程 V2 队列恢复凭据刷新和中断存储迁移。升级或降级前必须停止所有 Harness 进程，详见[集成与降级指南](plugin-integration.md)。
- 修复 dsh web 下 Host 控制/Relay WebSocket 的 Origin；保留浏览器校验。新增 Host 调试日志存储与设置中的可展开日志抽屉。
- Harness 支持时，可从本机 Desktop 弹窗升级 npm 安装的 Remote；GitHub/本地安装保留发布页入口，远程连接仍不能替换拥有它的 Remote 插件。
- 新增同版本独立 `ds-harness-remote-tui` 组合包，适用于 Harness 0.2.2-rc.1；真实 dsh-TUI 0.20.1 与 Android 72 在 haru 的核心跨设备验收通过。
- 修复可信工作区别名下合法绝对路径误拒绝，继续拒绝越界与内部符号链接；修正 macOS 临时目录在打包运行时校验中的路径规范化。
- TUI npm 发布失败不再阻断后续 GitHub Release / APK；最终版本通过全仓生产构建、类型检查、测试与 GitHub/npm 打包 WebRTC 回退冒烟。


## 0.6.4 — 2026-11-08

Android build 71.

### English

- Add DS Bot 0.3.0 conversations, groups, agent badges, settings subpages, schedules and desktop installation guidance.
- Android: keep the chat input editable and preserve each conversation's local draft while the Host is unreachable; sending still requires a reconnected, user-triggered send.
- Add offline session instant-open, cached reading while hosts are offline, direct workspace creation, host switching and connection diagnostics.
- Improve pairing and sign-in with DSH-Go pairing, compact QR, editable server address, clearer account labels and responsive login layouts.
- Fix session catalogue handling for oversized shared lists, corrupt identity recovery, reconnect behavior and delayed packets on destroyed links.
- Add Windows Codex CLI discovery and recover lost self-hosted refresh responses without revoking valid credentials.
- Normalize release bundle paths, add bilingual issue forms, and publish the repository license.

### 中文

- 新增 DS Bot 0.3.0 多会话、群聊、本地 Agent 标识、设置二级页、日程联动和电脑端安装指引。
- Android：主机断线期间聊天输入框仍可编辑，并按会话保留本地草稿；恢复连接后仍需用户手动发送。
- 新增离线会话秒开、主机离线缓存阅读、侧栏直接创建工作区、主机切换和连接诊断。
- 改进 DSH-Go 配对、紧凑二维码、可编辑服务地址、设备账号标签和响应式登录布局。
- 修复超大共享会话目录、损坏身份恢复、重连行为和已销毁链路延迟包处理问题。
- 新增 Windows Codex CLI 发现，并在自部署 Server 丢失刷新响应时恢复有效凭据。
- 统一发布 bundle 路径，新增中英文 Issue 表单并补充仓库许可证。

## 0.6.3 — 2026-11-05

Android build 71.

### English

- Support DeepSeek Harness `0.2.2-rc.1`: remote session images load again with the new attachment reference contract, CodeX/ACP sessions keep live state updates with the new projection frames, and the newly added Trajectory raw results, automation editing and third-party plugin update surfaces work over Remote. Harness `0.2.1-rc.5` remains supported and validated.
- Document online updates for Remote itself in DSH 0.2.2 Plugin management: npm installations can check versions and update, with DSH attempting to restore the previous version after a failed hot update; GitHub and local link installations must switch to npm first.
- Require Node.js `>=24.9`, matching Harness 0.2.2. The Linux installer now provisions Node.js 24.9.0.
- Fix a Harness 0.2.2 reconnect loop caused by opening the forwarded Remote event stream without a calling owner Peer.
- Inline the Host bundle's runtime dependencies, so installations that do not carry the package's runtime dependencies (local-path links, manual copies and generated installs) no longer fail to load with `Cannot find package 'ws'`.
- Ship the browser/Desktop Host surface only: dsh-TUI integration is removed from this release and returns in a later version, so the plugin no longer registers a terminal `/remote` command or a terminal-only Host entry.
- Preserve other plugins named `dsh-remote` when Remote starts. Only the owned `@dsh-remote/plugin` legacy name is disabled automatically; if an older local installation used the bare name, check its origin before disabling it manually.
- Add a shortcut to Remote settings on the Harness Plugins page, plus one-click installation and configuration scanning for ACP backends; support image prompts for Hermes and fix OpenCode cancellation notifications.
- Android: render Mermaid diagrams offline, support Intelligent UI in Bot mode, add Background Jobs logs and termination, and group subtasks and agent teams in a collapsible activity dock.
- Android: add automation management and form-based creation, lock-screen live task notifications with session deep links, workspace grouping and manual session ordering, and fullscreen message editing. Refine text selection, task cards and session drawer navigation.
- Restore native workspace/session subscriptions after reconnect; surface expired Client authorization with a sign-in prompt and improve outage status and lease countdowns.
- Improve WebRTC fallback and mobile reconnection, preserve established data connections during control-channel outages, upgrade werift to 0.26.0, and prefer the Harness-bundled Node runtime for native WebRTC.
- Fix file preview access outside the authorized workspace and serialize identity creation to prevent mismatched key pairs during concurrent startup.
- Self-hosted Server: add optional LAN/P2P/TURN signaling coordination and short-lived coturn credentials. Configure `DSH_SERVER_STUN_URLS`, `DSH_SERVER_TURN_URLS` and `DSH_SERVER_TURN_SECRET` as needed; deployments without ICE configuration retain Relay-only behavior.
- Self-hosted Server: support client-IP rate limits behind a trusted reverse proxy, configurable handshake timeouts and structured connection diagnostics.
- Improve rate-limit messages and connection recovery, and refresh the Android and plugin icons.
- Self-hosted Server: support inline device renaming, redirect immediately after sign-in, fix page refreshes on frontend routes, and revalidate the HTML entry so deployed updates reach existing clients.

Thanks to @dreamfarer-space, @bluesmilery, @ltmroberthk915, @stubborn726, @vccddd, Jerry Yu (@idealistichacker), Pcject Jiang (@Pcject), and @Sakura7301 for the features, fixes, and usability improvements in this release, and to everyone who reported issues and helped test it.

### 中文

- 适配 DeepSeek Harness `0.2.2-rc.1`：远程会话图片按新的附件引用契约重新可用，CodeX/ACP 会话的实时状态更新适配新的投影帧，新增的轨迹原始结果、自动化任务编辑与第三方插件更新界面可通过 Remote 使用。同时保留并已验证 Harness `0.2.1-rc.5` 兼容。
- 明确 Remote 自身的 DSH 0.2.2 插件页在线更新入口：npm 安装可检查版本并更新，热更新失败时由 DSH 尝试恢复旧版；GitHub / 本地 link 安装需先切换至 npm。
- 要求 Node.js `>=24.9`（与 Harness 0.2.2 一致）；Linux 安装器改为安装 Node.js 24.9.0。
- 修复 Harness 0.2.2 上转发事件流因缺少调用 owner Peer 而触发 Desktop 客户端重连循环的问题。
- Host bundle 内联运行时依赖；本地路径 link、手工复制或生成式安装等不携带包依赖的场景不再因 `Cannot find package 'ws'` 而加载失败。
- 本版本仅发布浏览器/Desktop Host；移除 dsh-TUI 集成并在后续版本单独提供，因此不再注册终端 `/remote` 命令和终端专用 Host entry。
- Remote 启动时不再自动禁用同名的第三方 `dsh-remote` 插件；只自动迁移自有的 `@dsh-remote/plugin` 旧名。若旧的本地安装使用裸名，请确认其来源后再手动禁用。
- Harness 插件页新增 Remote 设置快捷入口；ACP 后端支持一键安装与自动扫描配置，Hermes 支持图片消息，并修复 OpenCode 取消通知。
- Android 支持离线 Mermaid 图表、Bot 模式 Intelligent UI、后台任务日志与终止操作，并将子任务和智能体团队整合为可折叠活动停靠区。
- Android 新增自动化任务管理与表单创建、锁屏实时任务通知与会话深链、工作区分组和会话手动排序、消息全屏编辑；优化选词引用、任务卡片与会话抽屉导航。
- 修复重连后原生工作区与会话订阅无法恢复的问题；Client 授权失效时提示重新登录，完善断线状态与连接租约倒计时。
- 改善 WebRTC 回退与移动端重连，控制连接中断时保留已建立的数据连接；升级 werift 至 0.26.0，原生 WebRTC 优先使用 Harness 随附的 Node runtime。
- 修复文件预览越权读取工作区外文件的问题；串行创建身份，避免并发启动导致公私钥不匹配。
- 自部署 Server 新增可选 LAN/P2P/TURN 信令协调与 coturn 短期凭据签发。按需配置 `DSH_SERVER_STUN_URLS`、`DSH_SERVER_TURN_URLS` 与 `DSH_SERVER_TURN_SECRET`；未配置 ICE 时保持 Relay-only 行为。
- 自部署 Server 支持受信任反向代理后的客户端 IP 限流、可配置握手超时与结构化连接诊断。
- 优化服务限流提示与连接恢复，更新 Android 和插件图标。
- 自部署 Server 支持行内修改设备名称；修复登录后需手动刷新的问题、前端路由刷新时的 404，并让 HTML 入口重新校验缓存以获取部署更新。

感谢择梦舟（@dreamfarer-space）、@bluesmilery、@ltmroberthk915、@stubborn726、@vccddd、Jerry Yu（@idealistichacker）、Pcject Jiang（@Pcject）和玄安（@Sakura7301）为本版本贡献功能、修复与体验改进，也感谢所有反馈问题和参与测试的用户。

## 0.6.2 — 2026-11-03

Android build 70.

### English

- Add Hermes Agent as an opt-in remote backend through its built-in ACP server (`hermes acp`), with workspaces, history, streamed thinking and tool output, text prompts, approvals, and model selection on Desktop and Android.
- Check npm for the latest plugin version at startup and every 24 hours; show update hints on the sidebar Remote entry, the Remote dialog, and the host list, linking to GitHub Releases.
- Add a Standard / Compact style setting for the sidebar Remote entry.
- Redesign the Android visual system with the DeepSeek black/blue/white palette, grouped card lists, smooth toggles, and a new settings page.
- Upgrade Android chat typography and rich interactive components to align 1:1 with desktop link syntax and icons; add native text-selection quoting and desktop-aligned icons and usage panel; make Markdown links and bare URLs in AI replies tappable.
- Recover remote credentials across server outages and retry unstructured gateway authorization responses.
- Reconnect automatically after self-hosted server heartbeat timeouts.
- Render floating dialog backdrops through a body portal to avoid clipping by host containers, and expand the login form inline instead of the full-screen settings page.
- Isolate ACP live output per connection and failures per backend.
- Offload Android attachments to the workspace via chunked upload with path references in prompts, keeping drafts on upload failures.
- Upgrade the Intelligent UI offline renderer for schema compatibility, inline rendering within assistant turns, mobile styles, and question option descriptions.
- Degrade missing dsh-TUI completion and scenario services optionally so Host startup is never blocked; start reconnect backoff at four seconds.
- Compatible with and validated against DSH 0.2.1-rc.5.

Thanks 择梦舟 (@dreamfarer-space), @vccddd, @SternChiri, @bluesmilery, and @luojiyin1987 for their contributions.

### 中文

- 新增 Hermes Agent 远程后端：通过其自带 ACP 服务端（`hermes acp`）接入，默认关闭、可在 Remote 设置中开启；Desktop/Android 支持工作区、历史、流式思考与工具输出、文字消息、审批与模型选择。
- 插件启动时及每 24 小时匿名查询 npm 最新版本，本地落后时在侧栏 Remote 入口、Remote 弹窗与主机列表显示更新提示，直达 GitHub Releases。
- 侧栏 Remote 入口新增「标准 / 简洁」样式设置。
- Android 重做视觉系统：DeepSeek 黑/蓝/白配色、分组卡片列表、平滑开关与全新设置页。
- Android 升级会话排版与富交互组件，1:1 对齐桌面端链接语法与多态图标；接入系统原生选词引用与桌面端对齐的图标、用量面板；AI 回答中的 Markdown 链接与裸 URL 支持点击跳转。
- 修复 Server 故障或授权响应结构异常时远程凭据无法恢复、需要重新登录的问题。
- 修复自部署 Server 心跳超时后不再自动重连的问题。
- 浮层弹窗遮罩改经 body portal 渲染，不再被宿主容器裁剪；登录表单改为卡片内就地折叠展开。
- 修复 ACP 多连接同时在线时实时输出串到其他连接、单个后端失败影响其他后端的问题。
- Android 附件改为分块上传到工作区并以路径引用注入 Prompt；上传失败保留草稿，重试不重复上传。
- 升级 Intelligent UI 离线渲染器并完善 schema 兼容：组件在助手消息内联渲染、适配移动端样式与触控目标，问答选项描述正常显示。
- dsh-TUI 补全树与场景服务改为可选降级，缺少时不再阻塞 Host 启动；重连退避从 4 秒起步。
- 适配并验证 DSH 0.2.1-rc.5。

感谢择梦舟（@dreamfarer-space）、@vccddd、@SternChiri、@bluesmilery、@luojiyin1987 的贡献。

## 0.6.0 — 2026-10-29

Android build 69.

### English

- Update the Plugin and Android app release version to 0.6.0.

### 中文

- 将 Plugin 与 Android App 发布版本更新为 0.6.0。

## 0.5.23 — 2026-10-29

Android build 68.

### English

- Refresh Remote settings copy across supported languages to describe encrypted P2P access to DeepSeek Harness, Codex, Claude Code, and Pi workspaces on desktop, web, iOS, and Android.
- Simplify the Remote settings layout by removing the unused Server address field and keeping account authorization details together.
- Fix Remote panel refresh and close actions being blocked by the draggable panel header.
- Keep ACP settings available while removing the unused add-workspace entry from the Remote settings flow.
- Enable Remote Tools by default while preserving the setting to disable them, and keep Host discovery working when settings are unavailable.
- Harden deadlines and size limits for large responses, search projections, and connection lifecycle cleanup.
- Preserve CodeX session model metadata and stabilize settings writes during HMR reloads.

### 中文

- 更新所有支持语言的 Remote 设置文案，说明通过端到端加密的 P2P 网络访问 DeepSeek Harness、CodeX、Claude Code 和 Pi 工作区，并支持桌面、网页、iOS 与 Android 客户端。
- 简化 Remote 设置布局，移除不再需要的 Server 地址字段，并将账号授权说明与账号值放在同一行。
- 修复 Remote 面板弹出后刷新和关闭按钮有时无法点击的问题。
- 保留 ACP 设置入口，移除 Remote 设置流程中不再使用的新增工作区入口。
- 默认开启 Remote Tools，并在设置中保留关闭开关；修复设置不可用时仍能发现 Host 的问题。
- 加固大响应传输、搜索投影和连接生命周期的超时与大小边界，避免异常远端数据拖住连接。
- 修复 CodeX 会话模型元数据恢复，并稳定 HMR 重载期间的设置写入。

## 0.5.22 — 2026-10-28

Android build 67.

### English

- Add Android plugin management with Remote-adapted, installed, and experimental plugin groups, official settings editing, enable/disable controls, and desktop installation guidance.
- Refresh the Android sign-in setup with a modern branded layout, localized OAuth guidance, and more reliable callback loading and error handling.
- Enable Remote tools injection by default, with a setting to disable it, and hide Host mentions when Remote tools are disabled.
- Preserve native Remote settings navigation and compatibility with Hosts that omit optional control-route capabilities.
- Add Remote Host mentions with a reference popup that opens the selected Host or workspace from the native UI.
- Keep Remote settings on the native settings launcher across supported Harness versions and route the detailed settings entry through the plugin manager when required.
- Improve Android Host and plugin error presentation, including localized OAuth selection, callback loading, and clearer Host titles.
- Support rotating a pinned peer key without requiring a new membership when the peer remains authorized.

Thanks @dreamfarer-space for the Android plugin management and login setup redesign, Hui Xu for same-membership pinned-peer key rotation, and @liguobao for the Plugin, Android, and release integration work.

### 中文

- 新增 Android 插件管理：支持 Remote 适配、已安装和实验性插件分组，提供官方设置编辑、启用/停用控制及电脑端安装指引。
- 更新 Android 登录设置页，采用新的品牌布局，补齐本地化 OAuth 引导，并改进回调加载与错误处理。
- Remote 工具注入默认开启，支持在设置中关闭；关闭时隐藏主机提及入口。
- 保留原生 Remote 设置导航，并兼容缺少可选 control-route 能力的 Host。
- 新增 Remote 主机提及和引用弹窗，可从原生界面直接打开对应主机或工作区。
- 在支持的 Harness 版本中保持 Remote 设置使用原生设置入口，并在需要时通过插件管理器打开详细设置。
- 改进 Android 主机与插件错误展示，包括本地化 OAuth 选择、回调加载和更清晰的主机标题。
- 在设备仍具备成员授权时支持轮换固定 Peer 密钥，无需重新注册成员关系。

感谢 @dreamfarer-space 贡献 Android 插件管理与登录设置页改版，感谢 Hui Xu 贡献同成员固定 Peer 密钥轮换，也感谢 @liguobao 完成 Plugin、Android 及发版整合工作。

## 0.5.21 — 2026-10-27

Android build 66.

### English

- Fix the Remote login page showing Hosts before local credentials have been checked, and restore the sign-in state correctly after local sign-out.

### 中文

- 修复 Remote 登录页在本地凭据检查完成前提前展示主机列表的问题，并在本地退出登录后正确恢复登录状态。

## 0.5.20 — 2026-10-27

Android build 65.

### English

- Add native Remote Agent tools to discover online Hosts and workspaces, create and message Harness sessions, read history, wait for execution, and request interruption.
- Download Harness workspace files to the plugin machine and upload authorized local files into a Harness workspace; uploads support 1 GiB over LAN/direct P2P and retain the 20 MiB limit over relays, without overwriting existing files.
- Restore backend-aware Android Host session browsing, per-Host group expansion state, recent sessions, and the workspace switch entry.
- Fix the Remote workspace selection footer being obscured, and hide the sidebar browser entry that would still open a local browser while Remote mode is active.
- Fix Remote upload receipts incorrectly reporting local-file and target preflight failures as unknown.
- Restore Remote sign-in after Desktop sign-out and automatically reconnect Harness sessions after transient connection loss (#173), without replaying operations. CodeX/ACP virtual workspaces still require manual reopening.
- Fix WebRTC fallback dependency loading in Desktop plugin installations (#149).
- Add Android automation task lists, filters, details and deletion, with localized Host sidebar labels (#176).
- Add attachments from Android's system file picker (#174).
- Prevent repeated new-session taps from creating redundant empty conversations (#175).
- Improve Android screen-off connections and recovery on resume (#172).

### 中文

- 新增原生 Remote Agent 工具，可发现在线 Host 与工作区、创建和发送 Harness 会话任务、读取历史、等待执行及请求中断。
- 支持将 Harness 工作区文件下载到插件运行的本机，并将获准发送的本地文件上传到 Harness 工作区；上传在 LAN/直连 P2P 下支持 1 GiB，中继连接保持 20 MiB，已有文件不会被覆盖。
- Android Host 会话抽屉恢复按 Agent 后端浏览、按 Host 保存分组展开状态、最近会话和工作区切换入口。
- 修复 Remote 工作区浏览器底部选择栏被遮挡的问题，并在 Remote 模式隐藏仍会打开本机浏览器的侧栏入口。
- 修复 Remote 上传在本地文件或目标预检失败时错误返回 unknown 回执的问题。
- 修复 Desktop 退出账号后 Remote 登录入口无法恢复的问题，并支持临时断线后自动重连 Harness 会话（#173），不重放操作；CodeX/ACP 虚拟工作区仍需手动重新打开。
- 修复 Desktop 插件安装时 WebRTC 回退依赖加载失败的问题（#149）。
- Android 新增自动化任务列表、筛选、详情与删除入口，并补齐主机侧栏多语言文案（#176）。
- Android 支持从系统文件选择器添加附件（#174）。
- 修复连续点击新会话按钮创建多余空会话的问题（#175）。
- 改进 Android 息屏连接与唤醒恢复（#172）。

感谢 @dreamfarer-space（#172、#174、#175、#176）、@bluesmilery（#173）和 @seewhyme（#179）的贡献，也感谢 @xiongyuyang 与 @Sandwich-git 对本版本相关工作的支持。

## 0.5.19 — 2026-10-26

Android build 64.

- Fix Desktop plugin installation and updates failing with `werift: buffer resolves outside the generation and installation closure`; preserve the WebRTC fallback when native WebRTC is unavailable (#149, based on @Sandwich-git's work in #151).
- 修复 Desktop 插件安装和更新时出现的 `werift: buffer resolves outside the generation and installation closure` 错误，并保持原生 WebRTC 不可用时的回退能力（#149，基于 @Sandwich-git 在 #151 的贡献）。

Old generations containing external werift still need recovery through the host's official plugin management; this update does not rewrite their dependency trees.
含外置 werift 的旧 generation 仍需通过宿主官方插件管理恢复，本次更新不会重写其依赖树。

- **Compatibility:** the Host plugin, bundled client and Android no longer support legacy ApiProxy. Upgrade to a Host with Typert Remote support.
- **兼容性变更：** Host 插件、随包客户端和 Android 不再支持旧版 ApiProxy，请升级到支持 Typert Remote 的 Host。

- Fix Android conversation image previews, with full-screen viewing and retry (#159).
- 修复 Android 会话图片预览，支持全屏查看和重试（#159）。

- Improve Android auto-scrolling during replies; add reading-density settings and offline LaTeX formulas (#156, #157, #162, #164).
- 优化 Android 流式回复自动滚动，新增阅读密度设置和离线 LaTeX 公式显示（#156、#157、#162、#164）。

- Fix Android overriding remote permissions when continuing CodeX conversations (#160).
- 修复 Android 继续 CodeX 会话时覆盖远端权限的问题（#160）。

- Support DS Bot 0.2.1 side questions (`/btw`), group continuation, charts and calculator cards.
- 适配 DS Bot 0.2.1，支持旁问 `/btw`、群聊继续、图表和计算卡片。

- Fix oversized conversation history loading and connections launching a second Desktop (#161).
- 修复超大会话历史加载，以及连接时误启动第二个 Desktop 的问题（#161）。

- Keep users signed in during temporary outages, fix startup with device control disabled, and tidy the sidebar layout.
- 临时断网时保留登录状态，修复关闭设备控制后的启动行为，优化侧栏布局。

- Fix self-hosted Server Docker file permissions and browser extension localization packaging (#146).
- 修复自部署 Server Docker 文件权限和浏览器扩展多语言资源打包（#146）。

- Add a Japanese README and update installation instructions.
- 新增日文 README，更新安装说明。

Thanks @dreamfarer-space, @xiongyuyang, @bluesmilery, and @Sandwich-git for their contributions.

感谢 @dreamfarer-space、@xiongyuyang、@bluesmilery 和 @Sandwich-git 的贡献。

## 0.5.18 — 2026-10-23

- Harden reply parsing against deeply nested untrusted tool output and restrict truncated-result recovery to direct entries inside the replies array, preventing render-time stack overflow and unrelated-object attribution.
- 加固回复解析：限制不可信工具输出的嵌套深度，截断恢复仅接受 replies 数组内的直接对象，避免渲染时栈溢出及误将其他对象展示为回复。

- Refresh Android sign-in with discovered OAuth providers, Google authorization, per-provider QR login, and a server-switching modal in the overflow menu. Simplify the header, synchronize localized guidance, and add a GitHub attribution link.
- 更新 Android 登录页：按服务端能力展示 OAuth 方式，支持 Google 授权与各渠道扫码登录，将切换服务器移至三点菜单中的模态框；简化标题、同步多语言提示并添加 GitHub 署名链接。

- Render recognized, completed `group_relay` replies as conversation content without redundant completion/tool headers; retain failure and other tool diagnostics.
- 对已识别回复的 `group_relay` 特别处理：只展示群聊内容，隐藏重复的完成状态与工具层级，保留失败提示和其他工具详情。

- Show ds-bot group replies from tool results directly in Android Harness conversations, preserving message order and folded tool diagnostics.
- 修复 Android 普通 Harness 会话中群聊回复被折叠进工具活动的问题：直接展示回复正文，保留原始顺序与可展开的工具详情。

- Render ds-bot group reply payloads in individual Bot conversations as well as rooms, keeping reply text visible outside folded tool activity. Empty or unrecognized payloads retain the tool result display.
- 修复单 Bot 会话调用群聊工具后仍显示原始 JSON：按回复内容展示正文，不再要求群聊入口；空结果和无法识别的结果保留工具展示。

- Fix Android Harness queued-message visibility (#147): show locally accepted messages as unconfirmed when they leave the inbox before their echo, and prevent delayed queue projections from hiding durable user messages. Preserve delivery state across late acknowledgements and explicit queue actions. Queueing versus immediate-delivery behavior is unchanged.
- 修复 Android Harness 排队消息不可见问题（#147）：消息离开队列但回显尚未到达时，在聊天区保留“发送结果未确认”状态；迟到的队列投影不再隐藏已确认的用户消息。处理迟到 ACK 与队列操作的交错顺序；不改变排队与立即发送的既有行为。

- Fix Android conversation folder links: when a linked path cannot be previewed as a file, use the existing authorized directory listing and reopen it in the file browser on success.
- 修复 Android 会话文件夹链接：链接路径无法按文件预览时，尝试现有授权目录列表，成功后在文件浏览面板中打开目录。

- Validation: full workspace check and 794 tests passed (407 Plugin, 195 Android). Production build (including Android Hermes export) and DSH bundle validation passed; no new native-device or cross-device acceptance was performed.
- 验证：全仓 check 与 794 tests 通过（Plugin 407、Android 195）。生产 build（含 Android Hermes export）与 DSH bundle 校验通过；本次未新增原生真机或跨设备验收。

## 0.5.17 — 2026-10-22

- Serialize CI and release workspace builds: Android prebuild recompiles shared packages and could overwrite client-core output while Plugin bundling reads it. Verify both committed Plugin bundles again after the production build.
- CI 与发布全仓构建改为串行，避免 Android prebuild 重编译共享包时与 Plugin 打包并发读写 client-core 产物；生产构建后再次校验两份已提交 Plugin bundle。

## 0.5.16 — 2026-10-22

- Harden self-hosted Server Docker packaging against missing `@dsh-remote/protocol` entries (#146): explicitly install its manifest and compiled output, declare its package files, and load the Server import graph in the final image during build. Validated on haru with Docker: image build, healthy startup, pages/assets, login, cookie authorization, anonymous rejection and restart pass; Server type check and 12 core tests pass. The reported failure was not reproduced with a clean current-source build or the current published `latest` image; the original failing image remains unidentified.
- 加固自部署 Server 的 Docker 打包（#146）：显式装入 protocol 入口清单与编译产物，声明包文件范围，并在最终镜像构建时检查 Server 模块加载。haru Docker 构建、健康启动、页面与资源、登录、Cookie 鉴权、匿名拒绝及重启验证通过；Server 类型检查和 12 项核心测试通过。当前源码干净构建与已发布 latest 均未复现原报错，尚未确定当时出错的镜像。

- Render Markdown workspace previews with the shared native Markdown renderer and screen-width paragraph wrapping, instead of a horizontal source-code view. Preserve bounded text pagination and isolate preview content from Bot mention transformations. Type check and release build pass; APK installed. Device rendering verification remains pending.

- Save Android workspace files directly to system Downloads with MediaStore on Android 10+, avoiding the Android 11+ directory-picker restriction on the Downloads root. Copy bounded app-cache transfers into pending entries, publish only completed saves and clean failed/cancelled entries. Replace success alerts with a short toast; Android 8–9 retain directory selection. Type check and native release build pass; APK installed on Android 16. Actual Downloads save/cancellation verification remains pending.

- Move Save to phone into the file preview header beside Refresh, replacing the large inline button and persistent hint. Show header progress during saving; retain unsupported-preview and size-limit notices. Type check and release build pass; APK installed, visual device validation pending.

- Connect Android Bot Markdown file links to the existing session-scoped file preview panel, retaining Bot mention navigation and Host path authorization. File loading and errors use the shared workspace preview. Type check and release build pass; APK installed. Opening the reported Host file on-device remains to be verified.

- Make Android Bot message @mentions navigable through the current Host roster, including group replies and earlier messages. Reuse native Bot conversation navigation and resolve upstream bots.local links locally; leave other URLs inert. Type check, mention matching smoke checks and release build pass; APK installed. Device navigation verification remains pending.

- Fold Android Bot system context and receipts even when native history omits a turn identifier. Keep pending questions/approvals outside activity disclosures so they remain actionable without forcing internal context open. Type check and release build pass; APK installed. On-device expansion/collapse verification remains pending.

- Reuse the App home actions menu (devices, settings, about and updates) for the Android Bot home three-dot button; retain the adjacent Workspace switch and section creation buttons. Conversation dots still open Bot/group management. Type check and release build pass; updated APK installed; shared-menu interaction on the phone remains to be checked.

- Unify Android Bot controls with App button variants, theme colors/radii and shared modal surfaces. Share icon action rows and checked radio/checkbox rows across management, models, members and interactive cards; use secondary/quiet rejection, cancellation and history controls. Standardize sheet headers/close actions and pin editor submission controls below scrolling fields. Type check/release build pass; installed and visually checked Bot creation, group member selection with fixed footer, and Chief management. Live card/approval submission and dark-mode device validation remain pending.

- Simplify Android Bot creation to name and optional model, sending only those fields to the official create-bot operation. Group creation sends name/members and lets the Host select its default administrator. Keep advanced fields in Edit, collapse model selection by default, and use a single create action plus a close control. Type check/release build pass; APK installed. No Bot/group was created during validation.

- Add direct Bot creation beside My team on the Android Bot home, alongside the existing Groups creation entry. Replace conversation management’s primary-button stack with compact icon rows, avatar header, close control and separated red deletion; remove unrelated creation/mode actions from that sheet. Type check and release build pass; APK installed. Visual acceptance of this revision remains pending.

- Tighten Android Bot activity-to-reply spacing: remove the extra list gap and use a compact process disclosure while preserving its touch target. Type check/release build pass; reinstalled and visually checked Chief on the phone.

- Make Android Main Bots compact rows with a slightly larger 48dp avatar and no idle status label. Fold Bot conversation reasoning/tools with the shared activity renderer while retaining visible replies/cards and pending approvals. Initial layout follows the latest message without treating programmatic scrolling as user navigation. Type check and release build pass; reinstalled and verified Chief opens at its latest reply with intermediate tools collapsed.

- Restore a dedicated Workspace switch immediately left of the Bot header’s three-dot menu. The Host title opens device information again; equal-width side areas keep the title centered. Type check and release build pass; installed and visually verified on the phone.

- Replace the Android Bot system action alert with an in-app bottom sheet for Workspace, Bot/group creation and device information. Center Bot headers with equal-width side controls; the Host title has a dropdown entry back to Workspace. Type check/release build pass; installed and visually checked the title/menu and Workspace navigation on DSH-046.

- Remember Android Agent/Bot mode per server, account and pinned Host identity in encrypted local preferences. Restore it when returning to the Host or restarting the app; Bot preference takes precedence over automatic restoration of an old Agent conversation. Type check and release build pass; installed and verified Bot restoration after force-stop/relaunch and Agent restoration on Host re-entry on DSH-046.

- Android Bot rows now show the latest visible session outline; group rows use the Host-provided speaker/message preview, with role/member fallbacks. Exclude internal exchanges and reject stale catalog responses. Bot headers retain only the three-dot menu, containing Agent mode and creation actions; usage/schedule links use a subdued icon footer. Type checks, 5 Bot contract tests and release build pass; reinstalled and checked roster/group previews and header on DSH-046.

- Align Android Bot roster with DS Bot 0.2.0: native character avatars and stored colors/shapes, centered Main Bots, compact team rows without duplicate Main Bots, and member avatars for groups. Preserve upstream Apache-2.0 attribution. Type checks, Bot contract tests and release build pass; installed and visually checked on Xiaomi against DSH-046. Avatars are static; custom image avatars and theme/motion synchronization remain unsupported.

- Fix Android Bot loading failing with `undefined is not a function`: use cancellation checks supported by React Native’s AbortController. Reinstalled the release APK and verified roster and existing conversation history on DSH-046.

- Add native Android DS Bot mode from the button left of + in the Host workspace header, with team/group conversations, management, model selection, questions, one-time approvals and interactive cards. Host capabilities and the official Session catalog gate access; mutations are never replayed. Device smoke checks confirm roster/history loading; full interaction acceptance is pending.
- Android 主机工作区「＋」左侧新增原生 Bot 模式，提供团队/群聊、管理、模型选择、问答、单次审批与交互卡片。访问受 Host capability 和官方 Session 目录约束，不重放操作；真机列表与历史加载已验证，完整交互验收待完成。

## 0.5.15 — 2026-10-22

- Support official plugin configuration and enablement over Remote while hiding Remote itself from remote plugin management. Fix full-row sidebar hover and right-aligned Exit.
- 支持远程配置和启停官方插件，远程插件管理隐藏 Remote 自身；修复侧栏整行悬停背景与退出按钮右对齐。

- Enable native Harness automation task editing, deletion and delivery history over the encrypted Remote carrier. Keep task execution on the Host and creation through the official Agent tool; unknown schedule endpoints remain denied.
- 补齐原生自动化任务的远程修改、删除与投递历史接口；任务由 Host 执行，新建沿用官方 Agent 工具，未列出的日程接口仍拒绝。

- Add Japanese, Traditional Chinese, Spanish, German, and French to Android, including system locale matching. Language settings show System default, 简体中文, and English initially; tap “More ...” for all languages.
- Android 新增日语、繁体中文、西语、德语、法语及系统语言匹配；语言设置默认显示跟随系统、简体中文、English，点击「More ...」展开全部语言。
  Validation: Android type check, locale/formatter smoke checks (770 entries per language), production Hermes export and diff checks pass. Native UI and native-speaker review remain pending; the existing noble/hashes exports fallback warning remains.

- Remove persisted Android conversation text previews and the cache-clear setting; preserve drafts, favorites, reading positions and recent visits. Existing preview bodies are removed on load.
- 移除 Android 对话正文预览缓存及清理入口，保留草稿、收藏、阅读位置与最近访问；升级后加载时清除旧预览正文。

- Add an opt-in global mobile compact-history setting. Supporting Hosts shorten historical tool payloads per authenticated connection, preserving text, pagination, lifecycle and live approvals. Older Hosts keep existing behavior without mobile filtering. Reopen a conversation after changing the setting.
- 移动端新增默认关闭的全局「会话精简模式」；支持的新 Host 按已认证连接缩减历史工具载荷，保留正文、分页、生命周期和实时审批。旧 Host 保持原行为，手机不做本地精简；切换后重新打开会话生效。
  Validation: workspace check and 779 tests pass (Plugin 403, mobile 184); shared-package/Plugin build, DSH bundle verification, Android production Hermes export and diff checks pass. Native device and cross-device acceptance remain pending.

- Fix Android cards patched by later turns remaining stale while retaining stable history rows. Validate Harness workspace creation paths before writes, preserve the exact forwarded path, and include directory creation in the published Host bundle.
- 修复 Android 后续轮次更新旧交互卡片时显示不刷新的问题，保留历史行复用；工作区目录创建在写入前校验路径，保留原路径语义并同步 Host 发布 bundle。
  Validation: shared-package build, Plugin/Android type checks, 183 Android tests, 36 focused Plugin tests, DSH bundle verification and Android production Hermes export pass. The existing noble/hashes exports fallback warning remains; optional Intelligent UI renderer is absent (safe fallback). No native device or cross-device acceptance performed.

- Make Server-initiated tunnel closes visible at the default log level (#140): retryable closes now use info instead of debug, and `peer connection disconnected` records `closedBy` (`server`/`host`) with `retryable`. `CONNECTION_FAILED` is both a Server-issued code and a Host fallback, so the debug-only message made the two paths indistinguishable. No runtime transport behavior changed.
- 让 Server 主动关闭 tunnel 在默认日志级别可见（#140）：retryable 关闭由 debug 提升为 info，`peer connection disconnected` 增加 `closedBy`（`server`/`host`）与 `retryable` 字段。`CONNECTION_FAILED` 同时是 Server 下发的 code 和 Host 本地兜底，旧日志只在 debug 输出，无法区分两条路径。本次未改变运行时传输行为。
- Improve Android conversation browsing with backend-separated search, local favorites,
  per-conversation drafts, reading anchors and a jump-to-latest action. Keep bounded encrypted
  text previews scoped to server/account/Host identity, optional startup restoration and live
  task notifications. Show cached content immediately while fresh history and subscriptions
  are verified; ignore cancelled reads and deduplicate native Codex catalog snapshots.
- Android 对话侧栏增加后端分类、搜索和本机收藏；按对话保留草稿、阅读位置和受限加密文字预览，
  支持可选启动恢复与连接期间的任务通知。切换先显示缓存再核对最新历史，取消过期读取，并按原生
  Codex 对话 ID 归并重复目录记录。
- Add an opt-in read-only Codex history preview with authenticated-peer-scoped, expiring tool
  detail handles. Android requests large tool bodies on expansion; existing clients and older
  Hosts keep their original history flow.
- Allow DS Bot 0.2.0 interactive card replies (`view-reply`) over Remote; the Host's native DS Bot handler validates the pending card and answer. Cross-device acceptance remains pending.
- 放行 DS Bot 0.2.0 交互卡片的远程回复（`view-reply`），由 Host 原生 DS Bot handler 校验待答卡片及答案；跨设备验收待完成。

- Add an Android “Show status bar” switch in Settings, enabled by default. Changes apply after saving and persist across restarts and sign-out; clearing local data restores visibility. Android type checking passes; native device layout remains unverified. No presentation-only tests added.
- Android 设置新增「显示状态栏」开关，默认开启，保存后生效，重启和退出账号保留选择，清除本地数据恢复显示。Android 类型检查通过；原生真机布局尚未验证，未新增纯展示测试。

- Fix Android fork history routing: only sessions explicitly marked `origin: 'subagent'` use their durable parent address. Fork ancestry keeps normal session history, pagination and timeout recovery; subagent navigation and fallback titles use the same distinction. Android type checks, 154 tests and Hermes export pass; APK/device acceptance remains pending.
- 修复 Android 将 fork 会话误当 subagent 读取历史的问题：仅 `origin: 'subagent'` 使用父会话地址，fork 保持普通会话的历史、分页和超时恢复；子会话导航与默认标题同步区分。Android 类型检查、154 项测试与 Hermes 导出通过；APK/真机验收待完成。

- Fix sidebar footer layout corruption on Harness 0.2.x: Remote styles only its own official footer-slot entry, without overriding host CSS Modules classes or legacy better-sidebar account/connection rows. Expanded entries can shrink beside other actions; collapsed entries keep a 36 px icon seat. The active entry keeps Exit in normal flow so long host names can shrink without overlapping it.
- 修复 Harness 0.2.x 侧栏 footer 布局错乱：Remote 仅设置官方 footer slot 内自身入口的样式，移除对宿主 CSS Modules 类名及旧 better-sidebar 账号/连接条的覆盖；展开入口可与其他按钮并排收缩，折叠入口保持 36 px 图标区域；远程状态下退出按钮参与正常布局，长主机名收缩时不会与其重叠。
- Add a jump-to-latest button to the Android chat: once the user scrolls away from the newest turn, a floating down-arrow appears above the composer and returns the list to the end in one tap. The tap re-enables follow mode before scrolling, so a reply that is still streaming keeps following, and the button is hidden while the viewport already shows the latest turn. No new tests (presentation-only); type checking, 152 Android tests and the Android Hermes export pass. Real-device scrolling, TalkBack, landscape and streaming behaviour were not verified locally.
- Android 聊天新增「回到最新消息」按钮：向上翻离最新消息后，输入栏上方出现悬浮的向下箭头，点一下回到列表底部；点击先恢复自动跟随再滚动，仍在流式输出的回复会继续跟随最新一条，视口已在最新消息时不显示。本次不新增纯展示测试；类型检查、152 个 Android 测试与 Android Hermes 导出通过，真机滚动、TalkBack、横屏与流式表现未在本机验证。

## 0.5.14 - 2026-10-19

- Unifies first-party package/client versions at `0.5.14` (tag `v0.5.14`); Android `versionCode` and Expo iOS `buildNumber` advance to `58`.
- 自有包与客户端版本统一为 `0.5.14`（Tag `v0.5.14`）；Android `versionCode` 与 Expo iOS `buildNumber` 升至 `58`。
- Release validation: workspace type checks, 732 tests, production builds including Android Hermes export, version consistency and DSH bundle checks pass. The local Desktop build was confirmed by the user; APK generation and publication run in the release workflow.
- 发布前全仓类型检查、732 项测试、生产构建（含 Android Hermes export）、版本一致性与 DSH bundle 校验通过；本机 Desktop 修复版本已由用户确认。APK 生成与发布由 Release 工作流执行。

- Add a Save button beside the Remote sign-in Server address. Saving applies the Server and refreshes its sign-in methods automatically, discarding the previous QR flow and pending discovery results.
- Remote 登录面板的 Server 地址旁增加“保存”；保存后应用地址并自动刷新登录方式，清理旧二维码流程与迟到的登录方式结果。
- Animate the text suffix during Android connection/recovery (`.` → `..` → `...`) on the connection page, workspace recovery state and chat banner. Reserve the suffix width and keep timer updates inside the small suffix component. Type checking and arm64 Release APK build passed; the updated APK was installed and consecutive native screenshots confirmed the changing suffix on the connection page. No presentation-only tests added.
- Android 连接页、工作区恢复状态和聊天重连提示在原有文字后增加 `.` → `..` → `...` 动画，预留宽度防抖动，定时刷新仅作用于省略号组件。类型检查与 arm64 Release APK 构建通过，覆盖安装后连续真机截图确认连接页省略号变化；未新增纯展示测试。
- On the attached Xiaomi phone, switching to system Settings for about 84 seconds with the screen on retained the connection, process, foreground service and wake lock; returning did not trigger reconnection. This short app-switch check does not cover long background duration or screen-off freezing. Battery settings were unchanged.
- 已连接小米手机在亮屏状态切到系统设置约 84 秒再返回，连接、进程、前台服务与唤醒锁保留，未触发重连；保持现有省电设置。该短时切 App 验证不代表长时间后台或息屏冻结已通过。
- Synchronize Remote account sign-out with the already mounted settings page. One sign-out waits for both Host and Client cleanup and clears both credential stores even if revocation fails; Remote teardown rejects stale connection/workspace results and still closes the carrier when stream or preview cleanup fails.
- 修复 Remote 面板退出账号后设置页仍保留旧授权的问题：账号变化通过现有状态推送同步；一次退出等待 Host/Client 清理并清除两份凭据，单项撤销失败不跳过其他清理。退出后拒绝迟到连接/工作区结果，流或预览清理失败仍关闭底层连接。隔离浏览器烟测通过，真实 Desktop 跨设备验收待完成。

- Verify Android's encrypted Host path every 25 seconds with a five-second deadline, and run bounded recovery while backgrounded. Retain the existing foreground service across recovery attempts, publish connecting/connected/reconnecting notification states, and release it after exhaustion or explicit disconnect. Type checking, 149 Android tests and arm64 Release APK build passed; long screen-off and OEM battery-policy acceptance remains pending.
- Android 每 25 秒检查加密 Host 链路（五秒超时），后台同样执行有界重连；恢复期间复用既有前台服务与唤醒锁，通知同步连接中/已连接/断线重连状态，耗尽重试或主动断开后释放。类型检查、149 个 Android 测试及 arm64 Release APK 构建通过；长时间息屏与厂商省电策略仍待真机验收。
- After an in-place install on the attached Xiaomi phone with battery settings unchanged, a roughly four-minute screen-off/wake cycle delivered a carrier error and recovered the connection / chat in about 2.3 seconds without restarting the process. The wake lock was disabled by the system while asleep; this verifies that recovery only, not continuous screen-off networking or long-term stability.
- 保持小米手机现有省电设置，覆盖安装后约四分钟息屏/唤醒复测捕获 carrier error，约 2.3 秒后自动恢复连接、通知和聊天，进程未重启。息屏时系统仍将唤醒锁标记为 DISABLED；该结果只验证本次恢复，不代表息屏网络持续可用或长期稳定性通过。
- Follow-up Xiaomi system logs confirmed `greeze` froze the app and destroyed its live TCP sockets about 5.7 seconds after screen-off, despite its foreground service. Errors arrived after waking; continuous screen-off connectivity remains unresolved under that device's unchanged power policy.
- 后续小米系统日志确认 `greeze` 在息屏约 5.7 秒后冻结 App，并直接销毁其 TCP sockets，前台服务仍存在；错误在唤醒后投递。在现有省电策略下，息屏持续联网仍未解决。

- Load Android workspace/session catalogs only for the opened backend category; connection setup now probes availability without loading every backend. Refresh stays within the current category, category failures stay inline, and retired category requests cannot replace the current list or error. Home shortcuts load only their target backend. Type checking, 147 Android tests and APK build passed; the attached phone verified CodeX/OpenCode category switching and CodeX refresh without the OpenCode failure banner. OpenCode still returns its existing upstream internal error when opened.
- Android 工作区/会话目录改为点击顶部分类后按需加载；连接设备仅探测可用能力，不再预加载所有后端。下拉仅刷新当前分类，错误显示在对应分类内，切换后忽略旧分类迟到结果；首页快捷入口仅加载目标后端。类型检查、147 个 Android 测试和 APK 构建通过；已连接手机验证 CodeX/OpenCode 分类切换及 CodeX 下拉刷新，OpenCode 错误不再跨分类显示。打开 OpenCode 后，其既有上游内部错误仍存在。

- Place Android's global error banner below the system safe-area inset with its own overlay layer; expand close/retry targets to at least 44 dp so status-bar gestures and screen headers cannot block dismissal. Native device acceptance remains pending.
- Android 全局错误条按系统安全区移到状态栏下方，以独立浮层显示；关闭/重试按钮点击区域至少 44 dp，避免系统状态栏和页面标题栏遮挡点击。原生真机验收待完成。
- Keep the Android chat at the latest reply when keyboard/composer layout or measured message content changes. Only user scrolling changes follow intent; coalesce scroll commands with a trailing update so the final reply measurement is retained. Type checking and APK build passed; after an in-place install, the user confirmed on the attached phone that opening the keyboard keeps the reply bottom visible and scrolling up preserves the reading position.
- Android 聊天在键盘/输入栏布局或消息实际尺寸变化后继续跟随回复末尾；仅用户滚动改变跟随意图，合并滚动并保留最后一次更新，避免漏掉完整回复的最终位置。类型检查与 APK 构建通过；覆盖安装后，用户在已连接手机上确认弹出键盘仍能看到回复底部，手动上翻后保留阅读位置。
- Show connection loss/recovery on the Android workspace screen instead of a false “No workspaces yet” state. Offer reconnect and return-to-devices actions, hide creation/management while disconnected, and reload catalogs before showing the list again. Reconnecting from this screen does not reopen the previous conversation.
- Android 工作区页断线后显示连接中断/恢复状态，不再误报“还没有工作区”；提供重新连接和返回设备列表，断线期间隐藏新建/管理操作，连接并重新读取目录后再显示列表。从此页重连不主动打开上一段对话。
- Coalesce Android CodeX stream notifications in order, skip unchanged projections, and update only changed history items. Completion and approvals drain pending deltas; retired subscriptions cannot update a reopened session. Stabilize empty chat artifact props to reduce list churn. Device stacks linked both a receive-handler disconnect and a VirtualizedList crash to React's update-depth limit. The rebuilt APK passed one complete live reply on the attached phone; long-running and background validation remains pending.
- Android CodeX 连续流事件按顺序合并更新，跳过未变化投影，仅更新变化的历史项；完成与审批前处理完待刷新增量，旧订阅不能污染重开的会话。聊天空 artifact 属性保持稳定。真机堆栈确认消息处理器断线与列表崩溃均涉及 React 更新深度上限；重建 APK 后用户确认一轮完整实时回复与操作正常，长时间与后台验收仍待完成。

- Hide unavailable Android message usage and unsupported CodeX feedback/branch actions. Show CodeX message timestamps from upstream/history when available, otherwise retain the first local receipt time for live messages. Native APK/device acceptance remains pending.
- Android 消息用量无数据时隐藏；CodeX 隐藏不支持的点赞、踩和分支操作。消息时间优先使用上游/历史时间，实时消息缺少上游时间时保留首次本地接收时间；原生 APK/真机验收待完成。
- Apply the same cleanup to all Android workspace types: remove feedback buttons, keep branching only for delivered Harness messages with an event sequence, and share timestamp display between chat and trajectory. ACP history preserves missing timestamps as unknown; matching live/history rows retain known history times.
- Android 所有类型工作区统一移除点赞/踩，仅为带原生事件序号且已送达的 Harness 消息保留分支；聊天与轨迹统一显示时间。ACP 历史缺失时间保持未知并隐藏，实时消息使用首次接收时间；历史与实时合并时保留已知历史时间。
- Recover Android foreground carrier loss with up to three delayed attempts, Relay recovery for Auto WebRTC paths, and selected-session/history restoration without replaying prompts. Stop automatic retries on protocol/security refusals or connection replacement; hide the offline thinking indicator. Add payload-free carrier/secure-receive diagnostics. APK/device validation remains pending.
- 修复 Android 前台通道断开后只能手动重连的问题：最多延迟重试三次，Auto 下 WebRTC 掉线走新 Relay 连接，恢复当前会话及历史，不重发 Prompt。协议/鉴权拒绝与连接被替换停止自动恢复；断线时隐藏“正在思考”，补充不含消息内容的断线诊断。APK 与真机验收待完成。
- Repairs Android background connection service ownership: request Android 13+ notification permission, start before authentication awaits, keep RN timers eligible through a service-owned Headless JS task, and hold/release a partial CPU wake lock with the active carrier. Native startup failures reach the connection UI; retired connection callbacks cannot stop a replacement service.
- 修复 Android 后台连接保活：补齐 Android 13+ 通知权限，在异步鉴权前启动服务，通过服务归属的 Headless JS task 保持 RN 定时器运行，并按连接生命周期持有/释放 CPU 部分唤醒锁。原生启动失败传回连接界面；旧连接的迟到回调不能停止新连接的服务。
- On resume, verify a bounded encrypted capability round trip before retaining a locally open socket; restore the selected session through existing reconnect when unhealthy. Requires a rebuilt APK; screen-off/Doze/OEM device acceptance remains pending.
- 返回应用时通过有界加密 capability 请求确认链路，半开连接走既有重连并恢复会话。需重建 APK；息屏、Doze 与厂商省电策略的真机验收待完成。

## 0.5.13 - 2026-10-19

- Unifies all first-party package/client versions at `0.5.13`, matching tag `v0.5.13`; Android `versionCode` advances from `51` to `57`, skipping `52`–`56`, and Expo iOS `buildNumber` is `57`.
- 本仓库各自有包与客户端版本统一为 `0.5.13`，与 Tag `v0.5.13` 一致；Android `versionCode` 从 `51` 升至 `57`，跳过 `52`–`56`，Expo iOS `buildNumber` 同步为 `57`。
- Adds Host support for encrypted `workspace.upload.v1`: files up to 20 MiB can be saved only in the current session's Host-verified workspace root, with bounded chunks, per-connection/session isolation, no-overwrite publication and partial-file cleanup. Client-selected paths and generic filesystem RPC remain unavailable; the independent Remote Web upload UI/deployment is outside this release.
- Host 新增加密 `workspace.upload.v1`：单文件最大 20 MiB，只能保存到当前会话经 Host 验证的工作区根目录；分块有界、按连接/会话隔离、提交不覆盖已有文件，并清理未完成临时文件。不接受客户端目标路径或通用文件系统 RPC；独立 Remote Web 上传界面与部署不属于本次发布。
- Recover OpenCode titles in the shared browser projection: consume ACP title updates, retry catalog reads for up to twenty seconds after completion, and use the first user message temporarily when the native title is missing. History restores that fallback; stale reads and native placeholders cannot replace newer or manually renamed titles. No native database writes; independent Remote Web deployment remains pending.
- 修复 OpenCode 共享浏览器投影的标题恢复：接收 ACP 标题事件，回复结束后最多二十秒限时重读列表，原生标题缺失时临时显示首条提问；历史可恢复该临时标题，旧读取与原生占位标题不能覆盖新标题或手动改名。不写原生数据库；独立 Remote Web 部署仍待同步。
- Detect OpenCode ACP network options before startup, retaining the authenticated private listener on compatible CLIs and using stdio-only ACP when those options are absent. Unsupported native archiving fails explicitly without blocking session discovery or history; failed/partial probes fail closed and are cancelled on shutdown.
- 启动前检测 OpenCode ACP 网络参数能力：兼容 CLI 保留认证私有监听器，缺少这些参数时使用纯 stdio ACP。原生归档不可用会明确失败，不阻塞会话发现或历史；检测失败或参数不完整时拒绝启动，关闭后端取消检测。
- Verified with official OpenCode `1.19.3` (`opencode-ai`) and `2.0.32` (`@opencode/cli`), including both help formats, session discovery/recovery and v2 model selection; v1 native archive remains available. No Prompt or encrypted cross-device acceptance was performed.
- 已用官方 OpenCode `1.19.3`（`opencode-ai`）与 `2.0.32`（`@opencode/cli`）验证两种帮助格式、会话发现/恢复和 v2 模型切换；保留 v1 原生归档。未执行 Prompt 或加密跨设备验收。
- Adds QR sign-in to the Android client through an explicit “Sign in with QR code” entry. The login screen requests the Server provider list and displays the locally rendered same-origin `scanUrl` only after the entry is tapped; large screens use a bigger code, while browser OAuth and email/password sign-in remain available.
- Android 客户端新增「扫码登录」点击入口：只有点击后才会请求 Server provider 并展示本地渲染的同源二维码；大屏使用更大的二维码，浏览器 OAuth 与邮箱密码登录保留。
- Validates provider/QR responses against same-origin and malformed payloads, falls back to the legacy per-provider OAuth status endpoints on older Servers, and stops polling off-view or when the Server changes.
- 校验 provider/二维码响应的同源与格式；旧 Server 回退到 per-provider OAuth status 接口；离开扫码视图或修改服务地址时停止轮询/作废旧会话。
- Completes QR sign-in after the one-time token is claimed: the client stops polling immediately and drives device registration/navigation without render-dependent effect restarts, so a successful scan no longer ends with “QR code expired” or a skipped login.
- 修复扫码登录完成阶段：领取一次性 token 后立即停止轮询，设备注册与跳转不再依赖会随渲染变化的 effect 依赖，扫码成功后不会再次轮询已消费会话而显示二维码过期或跳过登录。
- Adds a tablet split view to the Android chat: at ≥760 dp wide the session list stays on the left and the conversation, header and composer render on the right; selecting another conversation updates only the right pane. Narrow and short windows keep the single-pane phone layout.
- Android 聊天页新增平板双栏：宽度 ≥760 dp 时左侧常驻会话列表，右侧显示会话头部、消息与输入栏；在左栏切换会话只更新右侧内容。窄屏和短窗口保持手机单栏布局。

## 0.5.12 - 2026-10-18

- Unifies all first-party package/client versions at `0.5.12`; Android `versionCode` and Expo iOS `buildNumber` are both `50`.
- 本仓库各自有包与客户端版本统一为 `0.5.12`；Android `versionCode` 与 Expo iOS `buildNumber` 均为 `50`。
- Fence ACP/CodeX requests and ownership rollback against disconnected peers and replaced backends; isolate retired Prompt completions and stop OpenCode history readers on shutdown or overflow.
- Fix Pi modern model/Thinking state confirmation and bound CodeX/ACP file-preview allocation before reading oversized files.
- Update compatible security patches in direct and transitive dependencies. Production-dependency audit findings drop from 32 to 5; the remaining Expo/Metro build-chain advisories and acceptance limits are tracked in [TODO](TODO.md).
- Fix CodeX new conversations with current App Server versions: a Thread without its first user message is projected as an empty history baseline instead of a failed read, so the Session opens and can be followed.
- Unlocks Android screen rotation and adapts chat content, the composer, bottom sheets, workspace dialogs and tool panels to landscape and short windows.
- 修复 ACP/CodeX 迟到请求与归属回滚越过断线/后端替换边界、旧 Prompt 污染新任务，以及 OpenCode 历史子进程关闭和超限清理。
- 修复 Pi 现代模型/Thinking 快照和切换确认，文件预览在读取超大文件前执行内存限额。同步兼容的依赖安全补丁，剩余 5 项 Expo/Metro 构建链公告与验收边界见 TODO。未升级或发布版本。
- 修复当前 App Server 版本下 CodeX 无法新建对话：尚未收到首条用户消息的 Thread 不再被当作历史读取失败，而是投影为空历史基线，新会话可以打开并跟随。未升级或发布版本。
- Android 客户端解除竖屏锁定，聊天内容、输入栏、底部弹层、工作区对话框与工具面板适配横屏和短窗口。

## 0.5.11 - 2026-10-18

- Unifies all first-party package/client versions at `0.5.11`; Android `versionCode` and Expo iOS `buildNumber` are both `49`.
- 本仓库各自有包与客户端版本统一为 `0.5.11`；Android `versionCode` 与 Expo iOS `buildNumber` 均为 `49`。
- Improves Android reply visibility and current-work navigation, adds conversation information, and removes cloud Host image packaging from this repository.
- 改进 Android 回复展示与当前工作导航，新增会话信息，并移除本仓库的云主机镜像打包入口。
- Thanks @sugershun for the Windows Desktop/Android compatibility report and version-pinned reinstall confirmation (#129). Continuing thanks to @pengyz (#115), @dreamfarer-space (#118, #126, #128) and @luojiyin1987 (#121, #123) for the earlier contributions this release builds on; these are not new 0.5.11 code contributions.
- 感谢 @sugershun 在 #129 中反馈 Windows Desktop/Android 兼容问题并确认指定版本重装有效；也感谢 @pengyz（#115）、@dreamfarer-space（#118、#126、#128）和 @luojiyin1987（#121、#123）此前贡献的代码、测试与文档，它们是本版持续改进的基础，并非本版新增代码贡献。

- Fixes the installer on macOS's system Bash 3.2, rejects unknown ACP model-selection session IDs, prioritizes exact model IDs and rejects ambiguous aliases, and preserves OpenCode history errors so failed reads can be retried instead of appearing empty.
- 修复安装器在 macOS 系统 Bash 3.2 下的语法错误；ACP 模型切换拒绝未知会话，模型 ID 优先精确匹配并拒绝有歧义的别名；OpenCode 历史读取失败保留错误供重试，不再显示为成功的空历史。

- Fixes OpenCode Files/Terminal requests and file change subscriptions rejected by an incorrect Cursor tool scope; backend and session scope checks remain strict.
- 修复 OpenCode Files/Terminal 请求和文件变化订阅被误按 Cursor 作用域拒绝的问题，保留严格的后端及会话隔离。

- Keeps ACP workspace conversations newest first, refreshes existing activity timestamps from the Host, and preserves the saved update time when reading history.
- 修复 ACP 工作区会话的时间排序：最近更新的会话优先，刷新时同步 Host 的更新时间，读取历史不再把时间改成当前时间。

- Adds OpenCode native session archiving on Desktop/Android through the same Host ACP process's authenticated loopback HTTP API. OpenCode persists the archive state; default catalogs hide archived sessions across restart while retaining history. Clients wait for confirmation and share catalog updates. Active turns cannot be archived; unarchive and other ACP backends are not supported yet.
- Desktop/Android 接入 OpenCode 原生会话归档，直接调用同一 Host ACP 进程的认证 loopback HTTP API；状态由 OpenCode 持久保存，重启后默认列表仍隐藏、历史保留。客户端确认后更新并同步目录；活动回复拒绝归档，暂不提供恢复或其他 ACP 后端原生归档。

- Adds confirmed Cursor/Claude model selection on Desktop/Android, isolates Cursor model settings by session, and adds Claude workspace/history/chat entry points with the display name Claude. Restored Claude prompts load the trusted session before starting; cancellation during loading cannot start a late turn.
- 接入 Desktop/Android 的 Cursor、Claude 真实模型目录及切换；Cursor 按会话隔离模型设置，补齐 Claude 工作区、历史和文字会话入口，显示名统一为 Claude。恢复 Claude 会话时先加载可信目录，加载期间取消不会启动迟到回复。

- Fixes OpenCode model selection using the Host's actual ACP catalog and confirmed per-session changes; removes hardcoded catalogs and false success on upstream errors. Adds Android AGY model/effort selection, standardizes the display name to Pi, and removes ineffective Cursor model choices.
- 修复 OpenCode 模型选择：读取 Host 实际 ACP 模型目录，按会话调用上游切换并确认结果，移除写死目录及吞错后的虚假成功；补齐 Android AGY 模型/思考强度选择，显示名统一为 Pi，并移除 Cursor 无效模型选项。

- Fixes OpenCode workspaces on a Host where the CLI is installed at the official `~/.opencode/bin/opencode` location, and wires OpenCode project/session discovery plus `session/load` history replay so saved conversations load again.
- 修复 OpenCode CLI 安装在官方 `~/.opencode/bin/opencode` 时 Host 无法发现后端的问题，并接入 OpenCode 的项目/会话发现与 `session/load` 历史回放，已保存的会话可以重新加载。

- Fixes RC.1 Desktop web boot against older Harness Hosts whose `ui-theme` settings omit the new font fields. Remote supplies missing display defaults in received settings views while preserving Host schemas, revisions and write refusals.
- 修复 RC.1 Desktop 连接旧 Harness Host 时，`ui-theme` 缺少新字体字段导致主题初始化失败、界面模块无法激活的问题。Remote 仅为接收到的设置视图补齐显示默认值，保留 Host schema、revision 和写入拒绝结果。

- Restores full Linux installation in the sole installer: requires root, bootstraps private Node.js/DSH/pnpm when DSH is missing, accepts one-time Host registration tokens and enables/starts a root systemd system service. Existing DSH is reused; unit ownership and Web capability are preflighted before token redemption. Real clean-server/reboot acceptance remains pending.
- 单一安装器恢复 Linux 完整安装：要求 root，缺少 DSH 时安装私有 Node.js/DSH/pnpm，支持一次性 Host Token 注册并启用、启动 root systemd 系统服务；复用已有 DSH，兑换 Token 前检查服务归属与 Web 能力。真实干净服务器和重启验收仍待完成。

- Keeps only the macOS/Linux installation entry, removes Windows installation/check scripts and separate uninstall/token wrappers, and directs removal to official Plugin management or CLI commands. Build/test utilities are unchanged.
- 安装相关脚本仅保留 macOS/Linux 单一入口，移除 Windows 安装/检查脚本及独立卸载、Token 包装入口；卸载统一使用官方插件管理或命令，构建/测试辅助脚本不变。

- Validation: workspace check, 683 tests in 101 files, production build including Android Hermes export, DSH bundle validation and npm package-entry checks pass. Bash 3.2/modern Bash installer file/pipe smoke checks pass. Windows, native APK/device, encrypted cross-device and clean-server/reboot acceptance remain pending; the Metro noble/hashes exports fallback warning remains.
- 验证：全仓 check、101 个文件 / 683 个测试、含 Android Hermes 导出的生产 build、DSH bundle 与 npm 打包入口检查通过；Bash 3.2/新版 Bash 安装器文件和管道执行烟测通过。Windows、原生 APK/真机、加密跨设备及干净服务器/重启自启验收仍待完成；Metro noble/hashes exports fallback 警告保留。

## 0.5.10 - 2026-10-17

- Unifies all first-party package versions at `0.5.10`, including Plugin, Android, VS Code, Browser, Server and shared packages; Android `versionCode` and Expo iOS `buildNumber` are both `48`.
- Adds Android Intelligent UI cards with version recovery, offline rendering and native confirmation for model-directed actions (#126 / #124). Release APKs bundle the pinned, audited renderer; full action/patch and reconnect device acceptance remains pending.
- Improves Android 14/15+ edge-to-edge system bars, keyboard and modal insets (#128), reliable sends, queue visibility, agent-team display and chat responsiveness (#115 / #118). Workspace sessions in the drawer expand three at a time.
- Adds OpenCode and Claude Host/Android workspace support alongside experimental Pi; encrypted cross-device acceptance remains pending.
- Adds real WebSocket relay security coverage and refreshes acceptance priorities (#123 / #121).
- Thanks @pengyz (#115), @dreamfarer-space (#118, #126, #128), @luojiyin1987 (#121, #123), and @liguobao for code, review, testing, documentation and release integration since `v0.5.8`.
- 本仓库各自有包版本统一为 `0.5.10`，包含 Plugin、Android、VS Code、Browser、Server 与共享包；Android `versionCode` 与 Expo iOS `buildNumber` 均为 `48`。
- Android 新增 Intelligent UI 卡片、版本恢复、离线渲染及模型操作前的原生确认（#126 / #124）；Release APK 打包固定审核版本的 renderer，完整操作/patch 与重连真机验收仍待完成。
- 改进 Android 14/15+ 沉浸式系统栏、键盘及弹窗避让（#128），补齐可靠发送、队列可见性、Agent 团队面板与聊天响应优化（#115 / #118）；抽屉中每次展开三个工作区会话。
- 在实验性 Pi 基础上加入 OpenCode、Claude Host/Android 工作区支持；加密跨设备验收仍待完成。
- 增加真实 WebSocket Relay 安全验证并更新验收优先级（#123 / #121）。
- 感谢自 `v0.5.8` 以来参与本版的 @pengyz（#115）、@dreamfarer-space（#118、#126、#128）、@luojiyin1987（#121、#123）及 @liguobao，贡献代码、审查、验证、文档与发布集成。

The following entries retain the implementation and validation milestones recorded during development; later client integration supersedes earlier Host-only scope notes.
以下保留开发期间的实现与验证记录；后续客户端接入已扩展早期仅 Host 的范围说明。

- Updates the Harness baseline to `0.2.1-rc.1` and Cordis to `4.0.5`. Admitted Remote connections own independent Gateway Peers, including event replies and Fetch routes. Adapts native duplex terminals to the existing bounded terminal tunnel with Host acknowledgements and no input replay; supports RC.1 projection results and isolated CodeX/ACP projection reads. Cross-device and native-device acceptance is pending.
- Harness 开发基线升级至 `0.2.1-rc.1`、Cordis `4.0.5`；已认证连接使用独立 Gateway Peer，覆盖事件回复和 Fetch 路由。官方双向终端接入既有有界终端隧道，按 Host 确认输入且断线不重放；补齐 RC.1 投影结果与 CodeX/ACP 独立投影读取。跨设备与原生真机验收仍待完成。

- Splits the four handwritten source files over 2,000 lines into Plugin client views, CodeX catalog/history projections, Android account/workspace actions and chat components. Existing public entries and protocol behavior are preserved; Harness lifecycle tests no longer start installed Agent CLIs.
- 四个超过 2000 行的手写源码按领域完成首轮拆分，保留既有入口与协议行为；Harness 生命周期测试隔离本机 Agent CLI。
- 修复 Android 账号刷新与工作区操作的迟到结果竞态：账号切换立即失效旧刷新，凭据及信任清理按序执行；工作区结果校验连接代次、后端实例和操作归属，旧成功或错误不能覆盖当前目录、错误与忙碌状态。新增 7 个核心契约测试（命名场景矩阵）；全仓 check、647 tests 和 Android Hermes 生产导出通过，未进行原生真机或跨设备验收。
- 进一步将 Android store、CodeX/ACP virtual Harness、Plugin client runtime 按连接、会话、实时投影、事件载体和控制路由拆分；四个入口及本轮新模块均低于 1000 行。全仓 check、640 tests、生产 build/Hermes、DSH bundle 校验及浏览器投影烟测通过。

- Centers Android home/single-action headers and removes raised button backgrounds from toolbar icons. Host details show the platform on the right and separate DSH and Remote plugin version rows.
- Android 首页及单操作标题栏保持居中，移除工具栏图标外层按钮背景和阴影；主机列表在线/离线改为纯文字，移除列表改名图标；主机信息页在名称后提供重命名图标、右侧显示系统类型，DSH 和 Remote 插件版本分别成行；连接页版本信息以 `DSH 版本号 | Plugin 版本号` 单行居中展示。

- Android connection progress shows Harness and Remote plugin versions. Workspace headers use an underlined, clickable Host name and remove network status and the overflow menu; Host details always expand network diagnostics.
- Android 连接进度页展示 Harness 和 Remote 插件版本；工作区标题改为带下划线、整段可点击的主机名，移除网络状态和右上角更多菜单；主机信息页直接展开网络详情。

- Android workspace lists and favorite/recent shortcuts consistently exclude Host-archived Harness sessions after refresh or reconnect. Archiving applies the confirmed archive set without a second catalog request; late results from a disconnected Host cannot overwrite the current connection.
- Android 工作区列表及收藏/最近访问快捷入口统一排除 Host 已归档的 Harness 会话，刷新和重连后仍保持隐藏。归档直接应用 Host 确认结果，不再依赖第二次目录读取；旧连接的迟到结果不能覆盖当前连接状态。

- Fixes Pi cancellation during initial cwd/session loading: cancelled preparations cannot start a prompt or clear a newer retry. Desktop Pi projection preserves error, cancellation and token-limit outcomes instead of reporting every turn as completed. Android restores Pi/AGY tabs only when their respective backend is available.
- 修复 Pi 首次 cwd/session 加载期间的取消：已取消的准备任务不能启动 Prompt，也不能清除后续重试状态；Desktop Pi 投影保留失败、中断和 token 上限状态，不再统一显示正常完成。Android 恢复 Pi/AGY 标签时分别检查对应后端可用性。

- Isolates Pi initial-load replay from live streams, preserving confirmed model/thinking configuration while rejecting load-time callbacks. Android Pi/AGY history recovery retains new-subscription live messages and completion catch-up instead of overwriting them with a delayed snapshot. Claude/Pi catalog and cached cwd validation reject retired backend generations after reconfiguration or shutdown.
- 修复 Pi 初次 load 的历史回放混入实时流：保留上游确认的模型/Thinking 配置，拒绝加载期间的 callback；Android Pi/AGY 历史恢复合并本次订阅的实时消息及完成 catch-up，不再由迟到快照覆盖。Claude/Pi catalog 与缓存 cwd 校验绑定后端实例，重配/关闭后拒绝旧代际结果。

- Preserves Pi history/catalog read failures instead of inventing an empty conversation. Restores native tool results, failures and terminal output, merges text chunks and coalesces concurrent history reads. Real local Pi model/tool-confirmation and restart/history/pagination/continue smoke tests pass; Pi still has no default per-tool approval, and pi-acp 0.0.34 does not replay original thinking, tool arguments, message IDs or timestamps.
- 修复 Pi 历史/目录失败被当成空对话、工具输出与错误丢失、文本 chunk 拆分及并发历史读取；真实本机模型工具确认、重启历史/分页/继续聊验证通过。Pi 仍无默认逐工具审批，pi-acp 0.0.34 未重放的原始 thinking、工具参数、消息 ID/时间不伪造恢复。

- Adds Claude ACP Host interruption and catalog/load/history recovery (#125), using a bounded, separate replay reader that does not interrupt active tools. Real Gateway tests confirm pending approval cancellation, running-tool interruption, and process restart with restored conversation context; client UI and encrypted cross-device acceptance remain pending.
- 补齐 Claude ACP Host 中断与 catalog/load/history 恢复（#125），使用有界独立 replay reader，不打断正在运行的工具；真实 Gateway 验证待审批取消、运行中断及进程重启后的上下文继续对话，客户端 UI 与加密跨设备验收待完成。
- Adds the initial, opt-in Claude ACP Host backend (#125). Local smoke tests use the existing compatible endpoint with `gpt-6-sol` through the real Claude Agent SDK adapter; client workspace/history and encrypted cross-device acceptance remain pending.
- Hardens ACP tool approvals: maps single-use choices to the upstream option IDs, rejects persistent grants and arbitrary permission results, and binds each handle to its connection/session/backend instance. Real Gateway checks cover deny, allow once, a fresh approval on the next tool call, cross-connection attempts and replay.
- 新增默认关闭的 Claude ACP Host 首批接入（#125），使用现有兼容端点与 `gpt-6-sol` 完成真实 SDK/ACP 烟测；客户端工作区、历史和加密跨设备验收待完成。
- 修复 ACP 工具审批：按上游真实选项 ID 映射单次允许/拒绝，禁止持久授权和任意 permission result，句柄绑定连接/会话/后端实例。真实 Gateway 验证拒绝、单次允许、下一工具重新审批，以及跨连接和重放拒绝。

- Adds experimental Pi Agent ACP support (#97), automatically detected and initialized unless explicitly disabled: Host detection, isolated session wrappers, catalog/history, streaming tools, interrupt and Host-confirmed model/thinking selection, with Desktop/Android in-memory workspaces. Local Pi/OpenAI and real Gateway recovery smoke tests pass; encrypted cross-device, Windows and native Android acceptance remain pending.
- 新增实验性 Pi Agent ACP 后端（#97），默认自动检测并初始化、尊重用户明确关闭：Host 检测、独立会话进程、目录/历史、流式工具、中断及上游确认的模型/Thinking，接入 Desktop/Android 内存工作区。本机 Pi/OpenAI 对话与真实 Gateway 恢复烟测通过；加密跨设备、Windows 与 Android 原生验收待完成。

- Fixes CodeX workspace re-entry after disconnect: restores the last successfully opened Thread from bounded, Host/Workspace-scoped memory, or chooses the latest catalog Thread without busy-read probes. Navigation memory is cleared on account sign-out; no mutations are replayed.
- Preserves CodeX history read failures instead of returning a successful empty baseline. Busy/timeouts and malformed pages remain errors; older App Server history API fallback is retained.

### 中文

- 修复 CodeX 断线后重新进入工作区的会话选择：从按 Host／工作区隔离且有界的内存中恢复上次成功打开的 Thread；无有效记忆时选择目录中最近更新的 Thread，不再通过 busy-read 探测跳到旧会话。退出账号清除导航记忆，不重放任何写操作。
- CodeX 历史读取失败不再返回成功的空基线；busy、超时及异常分页响应保留错误，同时继续兼容旧 App Server 的历史读取接口。

## 0.5.9 - 2026-10-16

- Separates Control authorization, ICE discovery, WebRTC negotiation and Noise handshake deadlines. Server-provided WebRTC budgets remain compatible, including 20-second fallback and legacy Servers without the optional field. Cancellation and disconnect settle startup and ignore late results.
- Applies the Server WebRTC budget to the Host responder as well, preserving its local default for legacy Servers and avoiding early closure while the Client is still negotiating.
- Keeps the Remote status strip, and the scrim of its connection panel, clickable in the Windows Desktop caption. The strip is placed in the title bar row, which the shell declares as the window drag region, so without an explicit opt-out every press only started a window drag; both surfaces now exclude themselves from that region with the same marker the shell's own caption controls use.
- Advances the Plugin and Android app to `0.5.9` (Android `versionCode 47`).

### 中文

- 拆分 Control 授权、ICE 配置获取、WebRTC 协商和 Noise 握手超时，兼容 Server 下发的 20 秒等待及不带该可选字段的旧 Server；取消或断线立即结束启动等待，并忽略迟到结果。
- Host 响应端同样采用 Server 协商等待时间，旧 Server 保留本地默认值，避免 Client 仍在协商时 Host 提前关闭 RTC。
- 修复 Windows Desktop 顶栏中的 Remote 状态条及其连接线路面板遮罩无法点击：状态条位于标题栏行内，而该行被 shell 声明为窗口拖拽区，未显式退出时点击只会变成拖动窗口；两处现使用 shell 自有顶栏控件相同的标记退出拖拽区。
- Plugin 与 Android App 升级到 `0.5.9`（Android `versionCode 47`）。

## 0.5.8 - 2026-10-16

- Refreshes Android with frosted floating headers, pill actions, a rounded floating composer, and a white light theme with subtle card outlines (#111, #112, #113).
- Keeps Remote login method tabs on one row.
- Advances the Plugin and Android app to `0.5.8` (Android `versionCode 46`).
- Thanks @dreamfarer-space for the Android interface improvements and Host compatibility/lifecycle fixes in #111, #112, #113, #116, and #117.
- Adds Android's locally saved default permissions for new Harness and CodeX chats: backend default, workspace write, or full access. Backend default preserves Harness computer settings and CodeX workspace write. Existing chats keep their permissions; new Harness chats require Host confirmation, and CodeX remembers the returned policy per Host and Thread.
- Cancels Host Server HTTP requests, including authentication and response body consumption, when the runtime closes; keeps the request deadline active through body reads. The TUI lifecycle test uses an abortable local fixture instead of a live Server.
- Loads Node's SQLite builtin natively so AGY session discovery remains usable with older Vite test runners when the optional `sqlite3` CLI is absent.
- Preserves the caller's Peer when the gateway switch forwards local RPCs, preventing `gateway/internal` / missing `signal` failures with Harness `0.2.1-alpha.4`. Remote tunnel calls retain their existing three-argument contract.
- Removes Android's standalone Conversations menu and screen; conversations are accessed through their device's workspace. Archive confirmation no longer points to the removed screen.
- Rounds the pressed highlight on Android workspace conversation rows and adds padding around its contents.
- Replaces the minimal shared CodeX/ACP shell bridge with a Host-owned terminal controller: verified default/candidate interactive shells, xterm screen snapshots, bounded output followers, idempotent allocation and retryable process cleanup. Committed terminals survive request timeouts and disconnects; backend reconfiguration and Host shutdown await cleanup. Remote scopes, device ownership and input claims remain isolated.
- Adds conservative unattended reclamation only after two hours of confirmed idle activity without window holds or followers. PTY/activity support comes from the Host subprocess provider; the compatibility pipe fallback still lacks terminal resize and job control. Windows/Linux and encrypted cross-device acceptance remain pending.
- Fixes terminal cancellation after allocation commit and binds input to the current connection's follower even when attachment IDs are reused. Disconnect also revokes pending follows. ACP reconfiguration continues stopping changed backends after cleanup errors and retries unfinished cleanup when the same settings are saved again; affected backends stay unavailable until cleanup succeeds.

### 中文

- Android 更新毛玻璃悬浮顶栏、胶囊操作按钮和圆角悬浮输入框；浅色主题统一为白色，并增加精细卡片轮廓（#111、#112、#113）。
- Remote 登录方式选项保持单行显示。
- Plugin 与 Android App 升级到 `0.5.8`（Android `versionCode 46`）。
- 感谢 @dreamfarer-space 在 #111、#112、#113、#116、#117 中贡献 Android 界面改进及 Host 兼容性和生命周期修复。
- Android 设置新增「新对话默认权限」并保存在手机本地，可选择使用默认权限、工作区内修改或完全权限，自动用于新建 Harness / CodeX 对话。「默认」保留 Harness 电脑端设置与 CodeX 工作区内修改行为。已有对话不变；Harness 读取 Host 确认后的权限，CodeX 按 Host / Thread 保存实际返回的权限。
- Host 关闭时取消 Server HTTP 请求（包括鉴权和响应体读取），请求超时覆盖完整响应读取阶段；TUI 生命周期测试改用可取消的受控请求，隔离真实 Server。
- AGY 会话发现通过 Node 原生加载 SQLite 内置模块，兼容旧版 Vite 测试运行器且无需依赖可选的 `sqlite3` 命令。
- 修复 Gateway 切换器转发本地 RPC 时丢失调用方 Peer，导致 Harness `0.2.1-alpha.4` 返回 `gateway/internal` / 缺少 `signal` 的问题；远程隧道仍保留原有三参数调用契约。
- 移除 Android 独立「对话」菜单及列表页，统一从所属设备的工作区进入会话；归档确认文案不再指向已移除的页面。
- Android 工作区中的会话行按压高亮改为圆角，并为内部内容增加留白。
- CodeX / ACP 的简易 shell bridge 改为共用 Host 终端控制器：验证默认/可选交互 shell、xterm 屏幕快照、有界输出订阅、幂等创建和可重试进程清理。已创建终端不受请求超时或断线影响；后端重配与 Host 关闭等待清理，保留会话 scope、设备归属与连接输入权隔离。
- 无窗口持有者或 follower、连续两小时明确 idle 时才自动回收。PTY 和 activity 由 Host subprocess 提供；兼容 pipe 仍不支持终端 resize/job control。Windows/Linux 与加密跨设备验收待完成。
- 修复分配提交后的请求取消，并将输入权绑定到当前连接的 follower，即使复用 attachment ID 也不能跨连接输入；断开同时撤销尚未完成的 follow。ACP 重配遇到清理失败仍停止变化后端，再次保存相同设置可重试未完成清理，相关后端在清理成功前保持不可用。

## 0.5.7 - 2026-10-14

- Discovers enabled OAuth providers from the Server for Desktop, CLI, and dsh-TUI login, including server-defined QR providers; older Servers fall back to configured GitHub/Zhihu status endpoints only when discovery returns 404.
- Clarifies Android recovery instructions when another Harness process holds a Session writer, including fully exiting the other process before retrying (#108, contributed by @dreamfarer-space).
- Reports the selected TURN relay node through the optional `transport.selected.turnNode` field and tolerates CodeX resume refusals for newly created, not-yet-persisted Threads when changing permissions; actual permission-update failures still reject the request.
- Advances the Plugin and Android app to `0.5.7` (Android `versionCode 45`).
- Adds a Host-side DS Bot operation allowlist: remote chat and roster management remain available; installation, upgrades, schedule mutations, credentials, capability scripts, and unknown operations are refused before local dispatch.
- Gates DS Bot roster and newly created Session responses on membership in the official Session catalog, with at most two refreshes for a missing identity; an already-ready catalog or a silently failed refresh cannot publish unknown Sessions.
- Restricts plugin route forwarding to the exact `api/bot` endpoint, preventing official Harness RPCs from bypassing the Remote allowlist, local settings restrictions, and terminal policy.
- Reports DS Bot forwarding refusals with distinct safe error codes in its native error envelope, including missing Host routes, unsupported carriers, disconnected or incompatible catalogs, and catalog readiness failures.
- Adds the native schedule UI's read-only `schedule/list` and `schedule/catalog` endpoints to the fixed Remote allowlist, keeps remote RPC failures in the official response envelope, and dispatches Host plugin routes through the official Connection Fetch carrier on Desktop without requiring a local HTTP server.
- Keeps sidebar footer plugin entries stacked vertically. The expanded Remote entry shows its icon and label below DS Bot; the collapsed sidebar retains a compact icon button. Bot mode keeps its account and Connect plugins controls together in their original row, with Remote on a separate row below. Tooltips retain the target name; connected expanded rows restore a separate Exit action, while the collapsed icon returns to local workspaces.
- Fixes DS Bot route forwarding to use the official control request envelope from page startup, retain proxy prefixes and cancellation, and refresh the official Session catalog before publishing remote roster changes. Disconnected, unsupported, and CodeX/ACP catalogs reject plugin route requests instead of falling back to local roster data.

### 中文

- Desktop、CLI 与 dsh-TUI 登录从 Server 发现已启用的 OAuth 登录方式，支持服务端定义的扫码 provider；仅发现接口返回 404 时兼容旧 Server 的 GitHub/知乎配置状态接口。
- Android 遇到其他 Harness 进程占用 Session writer 时，明确提示完整退出占用进程再重试（#108，由 @dreamfarer-space 贡献）。
- 通过可选 `transport.selected.turnNode` 字段上报实际选择的 TURN 节点；CodeX 新建且尚未持久化的 Thread 修改权限时，兼容其 resume 拒绝，真实权限更新失败仍保持拒绝。
- Plugin 与 Android App 升级到 `0.5.7`（Android `versionCode 45`）。
- Host 对 DS Bot 子操作实行固定白名单，保留远程会话与成员/群聊管理；安装升级、日程增删、凭据、能力脚本及未知操作在本机 dispatch 前拒绝。
- DS Bot roster 和新会话响应必须通过官方 Session 目录的 ID 校验，缺失时最多刷新两次；目录曾进入 ready 或刷新失败后正常返回，均不能放行尚不可解析的新 Session。
- 插件路由转发仅开放精确的 `api/bot` 端点，阻止官方 Harness RPC 绕过 Remote 白名单、本地设置限制和终端策略。
- DS Bot 转发拒绝保留原生错误封装与具体安全错误码，区分 Host 未加载路由、能力缺失、断线、后端不兼容和会话目录未就绪，避免统一显示 HTTP 502。
- 补齐原生日程 UI 的只读 `schedule/list` 与 `schedule/catalog` 固定白名单，远程 RPC 错误保留官方响应封装；Host 插件路由优先使用官方 Connection Fetch carrier，使 Desktop 不依赖本机 HTTP 服务。
- 侧栏底部插件入口保持上下排列；展开时 Remote 在 DS Bot 下方显示图标与文字，折叠时保留紧凑图标按钮；Bot 模式保留头像与「连接插件」原有整行布局，Remote 单独占下方一行。悬停保留目标名称；连接后展开行恢复独立「退出」按钮，折叠图标点击返回本地工作区。
- 修复 DS Bot 路由转发：页面启动即启用，使用官方控制请求封装，保留代理前缀与取消信号；发布远程 roster 变化前刷新官方会话目录。断线、不支持及 CodeX/ACP 目录下拒绝插件路由请求，避免回落到本地 roster。

## 0.5.6 - 2026-10-13

- Preserves image and Office preview bytes through the local Harness Connection HTTP hop by emitting official binary attachments from the Remote gateway switch.
- Advances the Plugin and Android app to `0.5.6` (Android `versionCode 44`).

### 中文

- 修复远程图片和 Office 预览经过本机 Harness Connection HTTP RPC 时丢失字节类型的问题：Remote gateway switch 使用官方二进制附件封装。
- Plugin 与 Android App 升级到 `0.5.6`（Android `versionCode 44`）。

## 0.5.5 - 2026-10-13

- Adds Android conversation archiving: archive from the chat header or with a swipe gesture, then find archived conversations from the Conversations screen.
- Aligns the Plugin settings page with the native DSH detail layout and keeps its injected locale dictionaries in a shared module.
- Closes oversized Harness Remote stream frames as failed without dropping the encrypted peer connection.
- Advances the Plugin and Android app to `0.5.5` (Android `versionCode 43`).

### 中文

- Android 新增对话归档：可在会话标题栏归档，也可在列表中滑动归档，并在“对话”页面查看已归档内容。
- Plugin 设置页适配 DSH 原生详情页布局，并将注入客户端的语言字典整理为共享模块。
- 超过安全消息大小的 Harness Remote 流帧会以失败结束，同时保持加密对端连接可用。
- Plugin 与 Android App 升级到 `0.5.5`（Android `versionCode 43`）。

## 0.5.4 - 2026-10-12

- Fixes Remote Web workspace image and Office preview responses by materializing Harness Gateway binary attachments on the Host and restoring them to `Uint8Array` in the client gateway.
- Rebuilds the Plugin bundle and synchronizes the Android/Plugin release version.


## 0.5.3 - 2026-10-11

- Keeps the Android remote connection alive in the background through a dedicated foreground service; returning to the app restores the ongoing session without reconnecting.
- Refines Android remote session tools: the Files/Terminal tool access now appears once a session is connected, with session tool, terminal, and workspace file panel fixes.
- Redesigns the Android device unbind interaction with new swipe gestures and animations (#99), contributed by @dreamfarer-space.
- Rotates a revoked Host identity when the account logs in again, so a revoked device can recover its credentials.
- Restores the `harness.api.v1` capability in the committed Plugin bundle and encodes remote workspace binary responses correctly.
- Advances the Plugin and Android app to `0.5.3` (Android `versionCode 42`).

### 中文

- Android 新增前台服务，切后台后保持远程连接；回到应用即可继续当前会话，无需重连。
- 优化 Android 远程会话工具入口：会话连接后即显示 Files/Terminal 工具访问，并修复会话工具、终端与工作区文件面板相关问题。
- 重做 Android 设备解除绑定的滑动交互与动效（#99），由 @dreamfarer-space 贡献。
- 账号重新登录时轮换已被撤销的 Host 身份，被撤销设备可恢复凭据。
- 恢复提交 bundle 中的 `harness.api.v1` capability，并修复远程工作区二进制响应的编码问题。
- Plugin 与 Android App 升级到 `0.5.3`（Android `versionCode 42`）。

## 0.5.2 - 2026-10-10

- Adds account-owned Host removal from the Android device list, with swipe-to-remove confirmation and local credential cleanup.
- Improves Antigravity ACP cancellation, restart recovery, thinking-stream capture, and tool completion status reporting.
- Serves unprojected Harness surfaces through the Host gateway so ACP clients can keep their existing workspace view.

## 0.5.1 - 2026-10-09

- Advances the Plugin and Android app to `0.5.1` (Android `versionCode 40`).

- Updates the Harness development baseline to `0.2.1-alpha.1`, retaining `0.2.0-rc.2` and admitting `0.2.2` prereleases; legacy ApiProxy is no longer a compatibility maintenance target.
- Adds fixed official timed-question and Claude Code Mods endpoints; Android claims timed questions, displays remaining time, and restores continued questions from Host projections without replaying replies.
- Preserves Web reverse proxy prefixes in the Remote status SSE URL.

- Fixes Android ACP live activity grouping for Antigravity and Cursor by retaining prompt boundaries, completion/interruption/failure evidence, and reply/tool ordering; AGY command and file tools use the existing collapsed process summaries.
- Aligns the Android saved-prompts button height and padding with the model selector.

## 0.5.0 - 2026-10-08

- Adds independent Cursor and Antigravity workspace types over the authenticated `agent.acp.*` data plane, including Desktop/Web memory projections and Android AGY conversation history and image prompts.
- Adds shared read-only workspace files and Host-controlled terminals to Cursor and AGY sessions, with session directory containment and device ownership enforcement.
- Loads AGY model and reasoning choices from the installed CLI, applies confirmed changes to the same conversation, caches the catalog per running backend, and avoids redundant CLI startup during model changes.
- Adds Android slash commands, inline references, message actions, new-conversation and trajectory controls, and a direct saved-prompts entry with persistent edits and deletions.
- Improves Android turn completion, interruption, error handling, and reconnect recovery; serves `/health` and `/ready` aliases in the self-hosted Server.
- Advertises structured `workspaceTypes` while preserving Harness and CodeX capability discovery for existing clients and Hosts.
- Applies backend switches live, disables undiscoverable workspace switches, and cancels backend initialization when disabled.
- Uses consistent capability and readiness checks on Desktop and Android; prevents late ACP history and subscriptions from replacing another conversation.
- Matches AGY project URIs exactly, handles encoded directory names and native file paths, and confines restored transcripts to the AGY brain directory.
- Replaces local-data-dependent AGY tests with isolated fixtures and preserves the main branch's Android session recovery improvements.
- Makes committed Plugin bundles reproducible across pnpm dependency layouts.
- Advances the Plugin and Android app to `0.5.0` (Android `versionCode 39`).

## 0.4.27 - 2026-09-30

- Fixes Harness version discovery for globally installed DSH CLI symlinks, so Hosts running `dsh 0.2.0-rc.2` report their Harness version again.
- Keeps the DeepSeek Harness 0.2.0 Desktop shell lookup and its version-gated workspace compatibility paths intact.
- Isolates development-service preview HTTP/WebSocket resources per Client and closes connections immediately when their ports are revoked, without affecting other allowed previews.
- Adds regression coverage for npm CLI symlinks and the `0.2.0-rc.2` Session V3 profile.
- Advances the Android app to `0.4.27` (`versionCode 38`) alongside the Plugin release.

## 0.4.26 - 2026-09-30

- Improves the Android conversation composer and adds more actions to the conversation menu.
- Adds transport heartbeat diagnostics and Noise IK golden-vector coverage for easier connection troubleshooting and protocol maintenance.
- Fixes the Windows uninstall path when optional plugins are missing, and keeps the committed Host bundle aligned with the merged release state.
- Advances the Android app to `0.4.26` (`versionCode 37`) alongside the Plugin release.

## 0.4.25 - 2026-09-29

- Desktop Remote Web and Android now merge multiple reasoning and plan segments from the same assistant turn into one default-collapsed analysis section. The answer remains visible, and tapping the section expands the complete reasoning.
- Both clients preserve tool activity rows while grouping Harness turns and CodeX turns consistently by their native turn identifiers.
- Advances the Android app to `0.4.25` (`versionCode 36`) alongside the Plugin release.

## 0.4.24 - 2026-09-29

- Fixes Harness version detection on the DeepSeek Harness 0.2.0 Desktop shell. When the running entrypoint is `@deepseek-ai/dsh-desktop-host` inside `app.asar`, the Host now resolves the `@deepseek-ai/dsh` package through the entrypoint's module scope instead of relying on the ancestor chain only, so it reports `harnessVersion` again.
- Restores the version-gated workspace compatibility paths on 0.2.0 Hosts, fixing the Remote Web file-change subscription and byte-range reads (legacy `workspaceFiles/changes` root-path injection, `workspaceFiles/readBytes` range nesting under `options`, and the 0.2 default-Workspace request shape).
- Advances the Android app to `0.4.24` (`versionCode 35`) alongside the Plugin release.

## 0.4.23 - 2026-09-29

- Upgrades the official DeepSeek Harness development baseline to `dsh-v0.2.0-rc.1` and publishes peer ranges for the new `0.2.0-rc.1` package line.
- Keeps Session V3 selection and the 0.1.7 workspace payload adaptations correct on `0.2.0-rc.1`, including command attachments and byte-range reads.
- Extends the authenticated fixed allowlist for the 0.2.0 native UI (`session/projections`, workspace application lookup, default workspace initialization, and session pinning).
- Advances the Android app to `0.4.23` (`versionCode 34`) alongside the Plugin release.

## 0.4.22 - 2026-09-28

- Fixes the latest Typert Remote provider-directory request by preserving the required plain-object `args` payload.
- Tightens the Typert gateway request type to match the current Remote contract and adds regression coverage for empty provider-directory calls.
- Advances the Android app to `0.4.22` (`versionCode 33`) alongside the Plugin release.

## 0.4.21 - 2026-09-28

- Updates Remote Web model configuration compatibility for DeepSeek Harness 0.1.7; the provider-directory payload regression in that release is fixed in 0.4.22.
- Adds one-time Host registration installers and the `ds-harness-remote register <server-token>` CLI command; the token installers enable the Host terminal setting for the registered service.

## 0.4.20 - 2026-09-27

- Restores the Remote settings page's sign-out action in both clean and unsaved states.
- Shows the local Host name and device ID in Remote settings.
- Includes localized package metadata for the DSH plugin manager.

## 0.4.19 - 2026-09-27

- Refreshes the published npm package README and release metadata to match the repository's current 0.4.18 feature set, compatibility range, self-hosted Server scope, and installation commands.

## 0.4.18 - 2026-09-26

- Primarily improves compatibility with DeepSeek Harness `0.1.7-rc.1`: the plugin handles the Volatile settings entry, updated Typert stream-open signature, workspace file change/read payloads, and the new byte response shape while retaining the `0.1.6` settings path.
- Keeps the legacy `0.1.6-alpha.2` Host path working, including onboarding acknowledgement handling when the older settings registry rejects the new welcome field.
- Thanks to [HuanLinOTO](https://github.com/HuanLinOTO) for the `0.1.7-rc.1` compatibility work and the accompanying fixes.

## 0.4.17 - 2026-09-22

- Fixes the CodeX workspace terminal in Remote sessions. The Host now answers the official `terminal/*` contract for `codex:<threadId>` scopes: `environment` carries `scrollback`, `shells` uses `{path,args,name}`, `list`/`create`/snapshot/state carry the full `WebTerminalInfo` with `controllerId`, mutations resolve to void, `retain` acknowledges with `retained`, and `follow` opens with a snapshot followed by `sequence + 1` output. The shell starts through the Host `subprocess` service (PTY) when available and falls back to a plain pipe otherwise; recovery screens replay a bounded output journal.
- Routes CodeX virtual Harness file and terminal requests from Desktop clients through the authenticated Host carrier, so remote CodeX sessions can use the Host workspace files and terminal APIs.
- Collapses the Host list on the Remote page while a Host is connecting, so the progress panel is on screen, and limits the list to five rows with internal scrolling.

## 0.4.16

- Restores the Remote settings card border and rounded corners in Harness 0.1.6, adds inner spacing, and limits the card width.

## 0.4.15

- Adds the native workspace file tree and read-only previews for Harness `0.1.6-alpha.2`.
- Adds remote terminals and development-service previews, enabled locally on the Host with settings that apply immediately. Previews currently require Desktop or a browser connected to a local Harness.
- Adds a single-account self-hosted relay with Docker deployment files, plus refreshed landing, login, and device-status pages. Remote Web conversations are not included.
- Adds macOS/Linux and Windows Host installation scripts and a downloadable Chrome/Edge extension ZIP.
- Fixes Host authorization recovery and repeated connection replacement between instances (#70).
- Switches Desktop Host status to live updates, reducing polling.

## 0.4.14

- Adds configurable ACP (Agent Client Protocol) IDE backends. The Plugin carries a
  backend-neutral `AcpGateway` plus a stdio JSON-RPC adapter, exposes the
  `agent.acp.v1` capability with bounded prompt and update limits, and lets the
  Remote settings surface enable, add, and probe backends (Codex, Cursor, Kimi,
  or a custom command). ACP is enabled by default but gated on an availability
  check, so a missing CLI reports `not installed` instead of failing the Host.
- Shows Host-side connected Clients in the Remote host picker as a
  `{count} connected` pill next to Refresh, with a dropdown that lists the peers
  and their platform, instead of a standalone settings card.
- Adds experimental DeepSeek Harness `dsh-v0.1.6-alpha.1` support to the Plugin
  and its Host/Remote carriers. `0.1.6` builds report patch `6`, so they already
  select the established v0.1.5 Session V3 Typert Remote Gateway profile and need
  no additional wire-format adapter or version branch.
- Extends the DSH peer dependency matrix to `>=0.1.5-alpha.1` and drops the
  `0.1.5-rc.1` upper bound, so the `0.1.6` line resolves as supported instead of
  being rejected by peer validation. The range is intentionally left open-ended.
- Moves the Plugin development, type-check, and test baseline to
  `@deepseek-ai/dsh-*@0.1.6-alpha.1`.
- Verifies the Web → Host main path against a standalone
  `dsh-v0.1.6-alpha.1` instance running the local Plugin build. Cross-machine,
  CodeX, Android, VS Code, and WebRTC coverage on `0.1.6` is outside this
  verification set and stays tracked in `docs/TODO.md`.
- Selects the command attachment field by Host version, so `dsh-commands` 0.1.2
  (`images`) and the newer attachment field both round-trip image prompts.
- Publishes the `harnessCapabilities` constant from protocol §17, documents the
  control extensions, marks `webrtcEnabled` as an implementation extension, and
  adds the `HARNESS_VERSION_INCOMPATIBLE` and `RESPONSE_TOO_LARGE` error codes.
- Android: opens on the device list titled `DSH Remote` instead of connecting to
  the remembered Host on launch (`resolveAutoConnectDevice` is kept but no longer
  routed), adds per-host workspace favorites shown as home-screen links that
  connect and open the workspace's latest conversation, falls back to the three
  most recently visited workspaces while Favorites is empty, shows the device and
  transport as the workspaces header with back navigation, and aligns assistant
  activity, reasoning, and answer text on one left edge.
- Android: offers the conversation quick actions (review changes, commit,
  review screenshot) in Harness conversations as well as CodeX ones, stops icon
  buttons from painting solid black interiors in the light theme (the plus showed
  up as a filled black circle) with the create buttons now using the accent tint,
  and keeps the remembered workspace collapse when a home-screen shortcut opens
  the list.
- Advances the Plugin, VS Code extension, and Android app to `0.4.14`
  (`versionCode 31`).

## 0.4.13

- Registers the Remote loopback control route directly on the DSH web server
  when available, preserving the same request rejection checks while restoring
  `/ds-harness-remote/*` control calls on newer Desktop hosts.
- Advertises legacy ApiProxy capabilities alongside Session V3 when the Host has
  both carriers, so older Remote Web clients can still select the rc.2 path.
- Lets Session V3 Desktop clients open legacy v0.1.2 Typert Remote Hosts by
  normalizing legacy session pages, follow snapshots, event names, message
  sources, replacement ranges, and history gaps at the Remote boundary.
- Keeps legacy Typert clients fail-closed against Session V3 Hosts and permits
  Codex-only Hosts to pass feature probing without requiring a Harness carrier.
- Advances the Plugin, VS Code extension, and Android app to `0.4.13` (`versionCode 30`).

## 0.4.12

- Upgrades the DeepSeek Harness `dsh-v0.1.5` compatibility baseline from
  `alpha.1` to `rc.1` across the Plugin, Android, and VS Code Typert clients.
- Extends the DSH peer dependency matrix to `0.1.5-rc.1` while retaining the
  existing Session V3 capability and mixed-generation rejection behavior.
- Normalizes released Remote sessions that still report the retired `code`
  agent preset to `ptc` in the Plugin adapter, Android app, and shared
  Typert Remote client so old sessions resume on `dsh-v0.1.5-rc.1` without
  patching Harness itself.
- Advances the Plugin and Android app to `0.4.12` (`versionCode 29`).

## 0.4.11

- Adds experimental DeepSeek Harness `dsh-v0.1.5-alpha.1` support across the
  Desktop Plugin, Android, and VS Code Typert clients.
- Advertises Session V3 Hosts with `harness.remote.v3` and rejects Desktop
  v0.1.2/V3 mixed connections before switching targets or mutating a Workspace.
- Updates the CodeX native projection for Session V3 headers, replacement ranges,
  assistant settlement streams, and strict event validation while retaining the
  `dsh-v0.1.2-alpha.1`–`rc.1` path.
- Narrows DSH peer dependency ranges to versions covered by the compatibility
  matrix and advances the Plugin and Android app to `0.4.11` (`versionCode 28`).

## 0.4.10

- Fixes Web and Desktop Codex approval controls to show Host-confirmed policy,
  require Host confirmation for changes, and preserve the current Thread policy
  when sending prompts or forking.
- Remembers the selected DSH or CodeX workspace tab per Host on Android and
  removes the redundant permission hint below the chat composer.
- Shows one active Desktop transport probe at a time, progressing from the LAN
  cue to P2P during direct negotiation and retaining the actual selected route.
- Aligns Account Authorization schemas and credential validation across the
  Plugin, Android, Browser, and VS Code clients, with shared protocol fixtures
  also consumed by Android tests.
- Advances the Plugin and Android app to `0.4.10` (`versionCode 27`).

## 0.4.9

- Refines the Desktop Remote workspace chooser with selected Host and version
  details in the header, direct Host switching, compact three-item DSH and
  CodeX lists, centered expand actions, backend-specific icons, and
  double-click opening without nested list scrollbars.
- Drives Desktop connection feedback from the Host runtime's real transport
  phases and selected route, and removes the extra simulated workspace-opening
  progress stage before handing control to the native Harness UI.
- Adds DSH and CodeX workspace tabs plus name/path search on Android, and opens
  the first conversation immediately after creating a workspace.
- Advances the Plugin and Android app to `0.4.9` (`versionCode 26`).

## 0.4.8

- Reworks Android workspace creation into one `New workspace` flow. When Codex
  is available, the creation sheet lets users choose DSH or Codex as the
  workspace type before selecting the Host directory.
- Improves Android reply feedback with a visible generating state before the
  first streamed item, activity indicators for active reasoning and running
  tools, and an animated streaming cursor.
- Advances the Plugin and Android app to `0.4.8` (`versionCode 25`).

## 0.4.5

- Fixes a `v0.4.4` Desktop startup regression where the Remote browser client
  could poll `/ds-harness-remote/status` before the local Connection service had
  registered the plugin control route, producing frequent HTTP 405 transport
  failures after upgrade. Desktop activation now waits for Connection again
  while dsh-TUI keeps its connection-less Host startup path.

## 0.4.4

- Fixes Codex permission inheritance so existing Threads can keep the App Server's
  persisted approval and sandbox settings, while explicit Android or Desktop
  permission changes still update the remote Thread before the next turn.
- Restores Android reopen and reconnect handling for active Codex turns by
  preserving `activeTurnId` in paged history and allowing the same trusted phone
  to interrupt a recovered in-flight turn after the connection is replaced.
- Hardens Codex Workspace authority by preferring `project/list`, falling back to
  exact `thread/list.cwd` roots only when needed, and validating descendant
  Workspaces with lexical and `realpath` containment.
- Adds the native dsh-TUI `/remote` flow, including default Host startup when no
  browser connection exists, CLI entrypoints, Tab completion, and refreshed user
  docs for GitHub installation.
- Advances the Plugin and Android app to `0.4.4` (`versionCode 24`).

## 0.4.3

- Adds the default-on Codex Remote domain with a settings toggle to the existing encrypted Plugin channel,
  with a fixed App Server allowlist, `project/list`-backed virtual Workspaces plus exact
  `thread/list.cwd` fallback when no projects are available, real descendant Workspace creation
  guarded by lexical and `realpath` containment, paged
  Thread history, live turn projection, prompts, interrupt, and approvals.
- Reuses the native DSH Workspace, Session, conversation, tool, permission, and
  approval surfaces for the Desktop in-memory projection without writing Codex
  data into DSH stores or logs.
- Extends Android with the same `codex.app.*` capability, including project and
  Thread navigation, paged history, model/reasoning controls, image prompts,
  interrupt, and one-time approvals.
- Preserves CodeX message images through the Desktop virtual Session projection
  and Android chat/history projection so safe PNG, JPEG, WebP, and GIF data
  images render in Remote.
- Adds Protocol v1 conformance fixtures and enforces bounded Control, Relay,
  WebRTC, and encrypted transport frames before payload decoding.
- Advances the Plugin and Android app to `0.4.3` (`versionCode 23`).

## 0.4.2

- Adds DeepSeek Harness `dsh-v0.1.2-alpha.2` compatibility while retaining the
  `dsh-v0.1.2-alpha.1` Typert Remote and `dsh-v0.1.1-rc.2` ApiProxy paths.
- Stops importing the `settingsNamespace` helper removed by Harness alpha.2;
  Settings registration now uses a literal that remains type-compatible with
  rc.2 and alpha.1.
- Preserves alpha.2 `RemoteError` identity across the encrypted Desktop stream
  bridge so Host failure codes are not collapsed to `gateway/internal` by the
  local Harness mux.
- Moves the compatibility build matrix to the alpha.2 Gateway, Client, Settings,
  locale, sidebar, slot, and settings UI packages and adds a Bundle regression
  check for the removed Settings export.
- Corrects prerelease peer ranges so strict npm resolution accepts both the
  claimed `0.1.1-rc.2` and `0.1.2-alpha.x` package families, without asking
  alpha installs to resolve the retired rc.2-only ApiProxy package.
- Advances the Plugin and Android app to `0.4.2` (`versionCode 22`).

## 0.4.1

- Replaces the withdrawn `v0.4.0` Release and tag so the alpha.1 Remote Client,
  Host support, and follow-up transport fixes ship as one supported version.
- Adds DeepSeek Harness `dsh-v0.1.2-alpha.1` Desktop support through the
  official Typert Remote Gateway carrier while retaining the
  `dsh-v0.1.1-rc.2` ApiProxy path.
- Adds encrypted Host capability discovery, alpha unary/stream/event routing,
  bounded large-envelope transfers, and a fixed fail-closed endpoint allowlist.
- Keeps an rc.2 Client compatible with older rc.2 Hosts through the legacy
  capability fallback, while rejecting mixed alpha.1/rc.2 Desktop generations
  before native UI switching or Workspace mutation.
- Fixes Host transport selection ordering so `transport.selected` cannot race
  the Noise handshake and bind the two peers to different WebRTC/Relay paths.
- Restores native `@roamhq/wrtc` loading from pnpm-linked DSH profiles on
  Windows, macOS, and Linux, with additional connection diagnostics.
- Correctly identifies private, address-hidden `host`/`prflx` candidate pairs
  as LAN while retaining public peer-reflexive paths as P2P.
- Keeps alpha.1 `dynamicCordisRunner/*` calls local instead of forwarding local
  UI/runtime loading to the selected Host.
- Refreshes Android connection progress, selected-route highlighting, compiled
  workspace verification, and client version metadata.
- Advances the Plugin and Android app to `0.4.1` (`versionCode 21`).

## 0.3.36

- Replaces `v0.3.35`; the previous Release and tag were withdrawn so recent
  connection-progress, login, Android, and remote File Viewer updates ship
  together.
- Fixes desktop and Android Remote connection progress so direct-path probing
  shows `LAN -> P2P` and finishes with the actual selected transport.
- Fixes the plugin QR login completion race and adds a refresh action for
  desktop Remote Hosts.
- Raises remote File Viewer Save As to 1 GiB on LAN/P2P while keeping TURN,
  Relay, disconnected, and unknown routes at 100 MiB.
- Refreshes Android connection transport labels and advances the Plugin and
  Android app to `0.3.36` (`versionCode 19`).

## 0.3.35

- Fixes desktop Remote connection progress so it only shows the first active
  probe group. Automatic connections now show `LAN -> P2P` while probing direct
  paths and finish with the actual selected transport, such as `Using P2P`,
  instead of advancing to TURN on a timer.
- Applies the same progress-route fix to the Android connection screen while
  keeping the full transport preference order for real negotiation and Host
  control-plane metadata.
- Advances the Plugin and Android app to `0.3.35` (`versionCode 18`).

## 0.3.34

- Fixes DSH Desktop startup after upgrading from legacy `dsh-remote` installs
  by moving the browser locale namespace to the canonical
  `ds-harness-remote` id.
- Adds startup migration for legacy loader entries named `dsh-remote` or
  `@dsh-remote/plugin`, disabling them once the canonical plugin is running.
- Adds a client singleton guard so duplicate loader entries cannot register
  duplicate browser contributions in one window.
- Advances the Plugin and Android app to `0.3.34` (`versionCode 17`).

## 0.3.33

- Uses an isolated native WebRTC helper under Electron so DSH Desktop can use
  the native Node RTC backend without loading the addon inside the signed app
  process.
- Prefers direct ICE before TURN/Relay and keeps selected candidate-pair
  telemetry in the desktop connection details.
- Fixes desktop Remote progress so the final route reflects the actual
  connected transport, such as `P2P`, instead of always ending on Relay.
- Advances the Plugin to `0.3.33`; Android remains at `0.3.32`
  (`versionCode 16`).

## 0.3.32

- Keeps the desktop Remote Host list showing the Harness version by sending
  `harnessVersion` during Host device registration as well as the control
  `hello` frame.
- Moves the Remote account sign-out action next to the current device name in
  the desktop Remote workspace window.
- Unifies the DSH plugin package, Cordis instance, settings namespace, and
  client module ids on `ds-harness-remote`.
- Advances the Plugin and Android app to `0.3.32` (`versionCode 16`).

## 0.3.31

- Shows the Remote Client connection probe order during Host connection, including LAN, P2P, TURN, and Relay steps in the desktop progress UI.
- Adds the preferred transport order to the desktop connection details panel with localized labels.
- Shows the same probe order on Android connection progress and device connection information screens.
- Gates remote File Viewer browser-side Save As by route: LAN, P2P, and TURN are allowed, while Relay and disconnected routes stay disabled.
- Advances the Plugin and Android app to `0.3.31` (`versionCode 15`).

## 0.3.30

- Lets authenticated Remote clients configure every settings namespace
  currently registered by the Host through the official Harness ApiProxy,
  including plugin settings and global credential references.
- Keeps configuration writes bounded and fail-closed: unknown namespaces are
  rejected, credential values remain write-only, and Host-local
  `settings.openDocument` stays unavailable remotely.
- Adds remote model-provider configuration and draft endpoint discovery while
  sanitizing discovery failures so submitted keys and endpoints cannot be
  echoed back through adapter errors.
- Adds a lightweight Chrome/Edge MV3 launcher that exchanges existing Web
  authorization for isolated Browser credentials, lists online Hosts, and
  opens the selected Host in Remote Web.
- Hardens VS Code disconnect and sign-out state, including serialized auth
  transitions and revocation with the latest rotated device credentials.
- Makes pull-request file inspection fail closed and limits Android APK builds
  to relevant changes.
- Advances the Plugin and Android app to `0.3.30` (`versionCode 14`).

## 0.3.29

- Keeps the Android conversation smooth while a reply streams: scrolling now
  follows streaming text at a throttled, non-animated cadence, and memoized
  chat rows stop unchanged messages from re-rendering on every delta, so back
  navigation and the keyboard stay responsive during long replies.
- Makes the Android workspace folder picker scrollable so deep project
  directories can be browsed, and removes the workspace subtitle for a
  cleaner header.
- Shows the Harness and plugin versions next to each Android device row
  (platform + DSH version + plugin version) and shortens the Windows label to
  `Win`.
- Advances the Android app to `0.3.29` (`versionCode 13`).

## 0.3.28

- Redesigns the Android device flow with a dedicated connection-progress page,
  clearer device/workspace navigation, a refreshed startup screen, and separate
  More, Settings, and About destinations.
- Adds in-app update checks with APK download/install handoff and progress
  feedback from the Android More screen.
- Renders reasoning as a compact, collapsed disclosure while it streams and
  after completion, tightens tool activity spacing, and fixes composer sizing
  when the Android keyboard opens or closes.
- Adds an offline refresh action to the conversation header. It reconnects the
  secure channel, reloads the current session baseline, and resumes in place
  without leaving the conversation.
- Aligns the Android app version with the GitHub Release at `0.3.28` while
  advancing its Android install sequence to `versionCode 12`, so in-app update
  comparisons remain accurate.

## 0.3.27

- Adds English and Simplified Chinese Android interfaces with a persistent
  in-app language selector and an option to follow Android's current locale.
- Localizes Android screens, status labels, dates, validation, and client-side
  connection errors, and declares both locales to Android's native app settings.
- Adds current Android device-list and image-prompt screenshots.
- Updates the Android app to `0.3.11` (`versionCode 11`).

`v0.3.27` supersedes `v0.3.26`; the previous Release and tag were withdrawn so
the Android localization and preceding fixes ship in one consolidated release.

## 0.3.26

- Adds an Android About & Updates section with the installed app/build version,
  the full open-source repository URL, and the latest GitHub Release URL.
- Keeps plugin-injected instructions and other model-facing context out of the
  Android transcript by requiring the authoritative human `source.kind = user`
  marker for both historical and live `user/message` events.
- Updates the Android app to `0.3.10` (`versionCode 10`).

`0.3.25` was withdrawn before `0.3.26` because
Android could display plugin-injected model context as user conversation rows.

## 0.3.25

- Adds Android photo-picker image prompts with previews, Host-projected image
  limit checks, and bounded ApiProxy transfer for large encrypted requests.
- Keeps image-only prompts visible in Android chat history and preserves local
  previews while the native user event reconciles.
- Splits the Android adaptive icon into a transparent foreground mark and a
  system-masked background, removing the nested border on launcher icons.

## 0.3.24

- Adapts the Remote ApiProxy bridge to DeepSeek Harness `dsh-v0.1.1-rc.2`
  image prompts and Host-side image preprocessing / Files API reuse.
- Allows the native read-only `session.attachment` lookup so sent and
  historical session images can render on the Remote Client.
- Adds bounded, ordered, per-connection chunk transport for large native
  ApiProxy requests and responses without raising the 4 MiB secure-message
  limit or exposing a separate upload/filesystem API.

## 0.3.23

- Adds progress details while the DSH Client connects to a remote Host and
  opens a remote workspace.
- Verifies installation and plugin loading against DeepSeek Harness
  `dsh-v0.1.1-rc.1`.
- Updates local DSH development peers to `0.1.1-rc.1` while keeping the
  published peer range compatible with older DSH builds.

## 0.3.22

- Adds provider-aware GitHub and Zhihu QR sign-in while keeping password
  sign-in available.
- Uses version tags as GitHub Release titles.

## 0.3.21

- Opens the workspace selected in the Remote picker instead of leaving the
  local workspace active.
- Includes the latest Android connection and chat stability fixes and
  deterministic client RPC termination errors.

## 0.3.19

- Namespaces the plugin's loopback Web RPC route as `/ds-harness-remote` so it can run
  alongside Remote Web UI plugins that own the public `/remote` route.

## 0.3.18

- Restores compatibility with legacy `0.3.15` Hosts: Remote workspaces and
  sessions continue to load, while the unsupported remote command catalog
  degrades to an empty compatibility catalog.
- Enables remote file viewing only when the selected Host version supports
  `fileviewer.read.v1`; legacy and unknown Hosts keep the provider disabled.
- Adds bounded, read-only remote file preview through `dsh-file-viewer` for
  compatible Hosts. Writes, uploads, execution, and `openExternal` remain
  unavailable.
- Adds detailed LAN/P2P/TURN/Relay connection-path diagnostics to the Remote
  header.

`0.3.17` was withdrawn because its Client could forward `commands.list` and
register the remote file provider against older Hosts without a compatibility
fallback.
