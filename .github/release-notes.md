# v0.6.13

Android versionCode **81** · iOS buildNumber floor **81** · HarmonyOS versionCode **1000232**

## 中文

- **DeepSeek Harness 0.4.0-rc.1** · 适配 0.4 的会话历史、附件读取、队列恢复、工作区文件和流式搜索，保留 0.3 兼容。已在同机桌面 Client 和官方 RC.1 Web Host 间验证 LAN 创建及重命名会话、Relay 读回，以及 Server 重启后自动重连并读回同一会话。
- **连接与重连** · 手机启动时优先查找最近连接的主机，网络恢复后更快重连。断线后可快速回退到 Relay，下次连接会重新尝试直连。P2P 传输大量历史记录时优先处理交互消息。修复 Windows 开启 Hyper-V 后可能漏识别外部网卡的问题。
- **Codex** · Android 和 iOS 可在会话中编辑、暂停或继续目标，刷新会话列表时保留目标状态。新会话首次成功发送文字消息后，Host 会为未命名会话生成短标题。修复部分 CLI、exec 和正在写入的会话未显示在列表中的问题。重新打开会话时恢复权限设置，历史回放保留工具调用之间的回复。
- **工作区与会话导入** · 修复切换 Harness 版本后远程工作区分组缺失、已有目录无法打开和空 ACP 工作区无法进入的问题。适配新版 DSH 会话导入，失败时区分历史读取和目标写入错误。
- **移动端会话** · Android、iOS 和 HarmonyOS 首次加载和上翻历史时每页最多读取 64 条消息。Android 和 iOS 会合并迟到的历史记录与实时回复，重连后补齐缺失片段，减少丢字和重复显示。连续调用工具时保留上次预览，减少界面跳动。
- **移动端操作** · 修复平板布局和外接键盘回车发送问题。iOS 打开终端时可正常调出键盘，操作栏保持可见。Android 预览图片时横滑不再误退到会话列表，小米 Android 17 设备改用常驻通知，避免任务文字难以辨认。
- **附件与文件** · Android 和 iOS 可在工作区 HTML 静态预览与源码之间切换。预览禁用脚本和外部资源。文件打开失败时会区分文件缺失、访问受限和连接异常。聊天附件卡片显示上传进度并支持取消。手机可打开 Host 允许读取的 `/mnt/data` 文件，Android 还可选择其他应用打开。
- **桌面工作台与蜂巢** · 工作区按最近活动分组排序，侧栏布局变化时仍可切换和退出远程主机。切换到 DSH Go 时自动显示配对二维码。修复 WSL 工作区图片读取和蜂巢跟随会话时选错直连节点的问题。
- **Codex 与 ACP 文件和权限** · 桌面端发送消息前会先上传引用的文件。手机刷新 ACP 会话列表时保留已确认的权限，并修复 OpenCode 会话目录、续聊和历史状态同步问题。
- **跨端 Agent 共享（可选）** · Remote 配合 [Agent Share](https://github.com/AkaraChen/agent-share)（`dsh-agent-share`）实现 Agent Runtime 与工作区解耦。Claude Code、Codex 等 Agent 在分享方的电脑上运行，文件读写和命令执行在使用方本机的 DSH 工作区完成，遵循当前会话权限。源码片段和命令输出可能传给分享方及模型服务。Host 默认允许已安装的 Agent Share 使用 `sshDevice` 通道，可在本机关闭（`agentShareEnabled: false`）。跨账号共享仍需通过支持 `agent-share-v1` 的多账号 Server 单独授权，授权可随时撤销。
- **自部署 Server** · 设置 `DSH_SERVER_WEBRTC_ENABLED=0` 可只用 Relay。用 `DSH_SERVER_MAX_UPLOAD_BYTES` 调整 TURN/Relay 文件传输上限，单位为字节，最高 1 GiB。留空沿用原额度，LAN/P2P 上限仍为 1 GiB。

## English

- **DeepSeek Harness 0.4.0-rc.1** · Remote supports 0.4 history, attachments, queue recovery, workspace files and streaming search while retaining 0.3 compatibility. In a same-machine test, the desktop Client created and renamed a session on the official RC.1 Web Host over LAN, read it over Relay, then reconnected automatically and read the same session after a Server restart.
- **Connections** · Mobile clients check the most recent Host first and reconnect sooner when the network returns. After a disconnect they can fall back to Relay and retry a direct route on the next connection. P2P prioritizes interactive messages during large history transfers. Fixed detection of external network adapters on Windows with Hyper-V enabled.
- **Codex** · Edit, pause or resume goals on Android and iOS. Goal status survives session list refreshes. The Host generates a short title for an unnamed new chat after the first text message succeeds. Fixed missing CLI, exec and writer-locked sessions in the list. Reopening a session restores permissions, and history retains replies between tool calls.
- **Workspaces and session imports** · Fixed missing remote workspace groups across Harness versions and problems opening existing directories and empty ACP workspaces. Session imports now support the newer DSH format and distinguish failures reading history from failures writing to the destination.
- **Mobile chats** · Android, iOS and HarmonyOS load up to 64 messages per page when opening a chat or scrolling back. Android and iOS merge late history with live replies and recover missing fragments after reconnecting, reducing gaps and duplicates. Tool previews stay visible between calls to reduce layout shifts.
- **Mobile controls** · Fixed tablet layouts and sending with Enter on a hardware keyboard. The iOS terminal now brings up the keyboard and keeps controls visible. Swiping through images on Android no longer takes you back to the session list. Xiaomi devices running Android 17 use standard ongoing notifications to keep task text legible.
- **Attachments and files** · On Android and iOS, switch between HTML source and a static workspace preview with scripts and external resources disabled. File errors distinguish missing files, denied access and connection failures. Track and cancel uploads from attachment cards. Mobile clients can open Host-authorized files under `/mnt/data`. Android also offers the system app chooser.
- **Desktop and Hive** · Workspace groups are ordered by recent activity. Host switching and exit controls stay available as the sidebar changes. Selecting DSH Go automatically displays the pairing QR code. Fixed image loading in WSL workspaces and Hive following the wrong directly connected node.
- **Codex and ACP files and permissions** · Desktop uploads referenced files before sending a prompt. Mobile clients retain confirmed ACP permissions when refreshing the session list. Fixed OpenCode working directories, session resumption and history synchronization on mobile.
- **Cross-device Agent sharing (optional)** · Remote works with [Agent Share](https://github.com/AkaraChen/agent-share) (`dsh-agent-share`) to decouple the agent runtime from the workspace. Agents such as Claude Code and Codex run on the provider’s computer. File operations and commands run in the recipient’s local DSH workspace under the current session’s permissions. Code snippets and command output may reach the provider and the model service. The Host allows the installed Agent Share plugin to use the `sshDevice` stream by default. Disable it locally with `agentShareEnabled: false`. Cross-account sharing still requires a separate, revocable grant from a multi-account Server supporting `agent-share-v1`.
- **Self-hosting** · Set `DSH_SERVER_WEBRTC_ENABLED=0` for Relay-only operation. Set `DSH_SERVER_MAX_UPLOAD_BYTES` in bytes to cap TURN/Relay file transfers at up to 1 GiB. Leave it unset to keep existing limits. LAN/P2P retains its 1 GiB limit.

## 升级说明 / Upgrade notes

建议同时升级 Client 和 Host。升级前请停止所有 Harness 进程并备份配置与凭据。使用新增的中继配置时，请一并升级自部署 Server。

Upgrade the Client and Host together. Stop all Harness processes and back up profiles and credentials first. Upgrade your self-hosted Server to use the new relay settings.

## 鸣谢 / Acknowledgments

感谢本版贡献者及参与反馈和测试的用户。Thank you to our contributors and everyone who reported issues or tested this release.

@canghai666x · @dreamfarer-space · @gcnyin · @gongfpp · @hairyfbot · @IosephusChen · @jsntcheng · @karlmoriaty · @little3tar · @ltmroberthk915 · @luojiyin1987 · @RamiNoodle733 · @rioyu123 · @rong5690001 · @Yubiao-Li · @zzalancelot
