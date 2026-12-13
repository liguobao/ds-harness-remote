# v0.6.11

Android versionCode **79** · iOS buildNumber floor **79** · HarmonyOS versionCode **1000230**

## 中文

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

## English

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

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Sign the HarmonyOS HAP with the original certificate to update an existing installation.

## 鸣谢 / Acknowledgments

感谢每一位提交代码、审阅 PR、报告问题和参与测试的贡献者。特别感谢 @xuezhi123go 报告 Linux 上 WebRTC 重连后线程未释放的问题（#872）。

Thank you to everyone who contributed code, reviewed pull requests, reported issues, or tested this release. Special thanks to @xuezhi123go for reporting that WebRTC threads remained active after reconnects on Linux (#872).

- **Timeline、会话与连接恢复 / Timeline, sessions, and connection recovery** · @gcnyin (#940, #943, #944, #952, #953)、@onesmash (#939)、@vccddd (#682, #770)、@luojiyin1987 (#899)
- **Host、终端与移动端 / Host, terminal, and mobile** · @louqingjie (#941)、@dreamfarer-space (#909–#915, #925–#931, #947)、@KouzakiUmi (#918)、@ccch1mneyyy (#920)、@chengxuyuanXie (#810, #948)
- **安装器、P2P 与移动端 / Installer, P2P, and mobile** · @sailtrack410 (#772)、@liguobao (#921–#924, #932, #934–#936, #950)
