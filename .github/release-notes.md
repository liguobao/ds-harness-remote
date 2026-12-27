# v0.6.13

Android versionCode **81** · iOS buildNumber floor **81** · HarmonyOS versionCode **1000232**

## 中文

- **收件箱与下载** · Android 和 iOS 聊天页顶部新增收件箱入口和未读角标。Android 工作区文件可在后台下载，在收件箱查看进度、删除记录或用其他应用打开文件。
- **移动端会话** · Android 和 iOS 在模型栏显示历史同步和重连进度，优化会话状态图标及思考、工具调用的折叠样式。修复重连后回复缺字或重复的问题。Android、iOS 和 HarmonyOS 的历史记录每页最多加载 64 条消息。
- **附件与文件** · Android 和 iOS 可切换 HTML 静态预览与源码，预览禁用脚本和外部资源。附件上传可查看进度或取消，支持打开 Host 允许读取的 `/mnt/data` 文件。加快 LAN/P2P 大文件下载，减少进度数字跳动。
- **移动端操作** · 修复平板布局和外接键盘回车发送问题。iOS 终端调出键盘后操作栏保持可见。Android 横滑预览图片时不再误退，小米 Android 17 设备改用常驻通知。
- **Codex** · Android 和 iOS 可编辑、暂停或继续会话目标。未命名会话首次成功发送文字消息后自动生成短标题。修复部分会话缺失、消息错序、图片消息重复和重新打开会话后权限未恢复的问题。
- **工作区与 ACP** · 修复切换 Harness 版本后工作区分组缺失、已有目录和空 ACP 工作区打不开的问题。移动端刷新列表时保留 ACP 权限，修复 OpenCode 续聊和历史同步问题。
- **Harness 0.4.0-rc.1** · 适配会话历史、附件、队列恢复、工作区文件、流式搜索和会话导入，保留 0.3 兼容。Android 模拟器在 0.4.0-rc.1 和 0.4.0-alpha.3 下均通过 LAN 会话创建与改名、Relay 读回和 Server 重启自动重连测试。
- **桌面端与蜂巢** · 工作区按最近活动排序，切换到 DSH Go 时自动显示配对二维码。Codex 和 ACP 发送消息前先上传引用文件。修复 WSL 图片读取和蜂巢跟随会话时选错直连节点的问题。
- **连接恢复** · 手机优先连接最近使用的主机，断线后可回退到 Relay，下次连接再尝试直连。P2P 加载大量历史时优先处理交互消息。修复 Windows 开启 Hyper-V 后漏识别网卡的问题。
- **跨端 Agent 共享（可选）** · 配合 [Agent Share](https://github.com/AkaraChen/agent-share)，Claude Code、Codex 等在分享方电脑运行，文件操作和命令按会话权限在使用方本机执行。源码片段和命令输出可能传给分享方及模型服务。Host 默认允许该插件使用 `sshDevice`，可设 `agentShareEnabled: false` 关闭。跨账号共享仍需支持 `agent-share-v1` 的多账号 Server 单独授权，可随时撤销。
- **自部署 Server** · 设置 `DSH_SERVER_WEBRTC_ENABLED=0` 可只用 Relay。`DSH_SERVER_MAX_UPLOAD_BYTES` 按字节设置 TURN/Relay 文件传输上限，最高 1 GiB，留空沿用原额度。LAN/P2P 上限仍为 1 GiB。

## English

- **Inbox and downloads** · Open the Inbox from the chat header on Android and iOS and see the unread count. On Android, download workspace files in the background, track progress, remove download records or open files in another app from the Inbox.
- **Mobile chats** · Android and iOS show history sync and reconnection progress in the model row. Updated session icons and collapsible reasoning and tool calls. Fixed missing or repeated text after reconnecting. Android, iOS and HarmonyOS load up to 64 messages per page.
- **Attachments and files** · On Android and iOS, switch between HTML source and a static preview with scripts and external resources disabled. Track or cancel uploads and open Host-approved files under `/mnt/data`. Large LAN/P2P downloads are faster and progress figures stay aligned.
- **Mobile controls** · Fixed tablet layouts and sending with Enter on external keyboards. The iOS terminal toolbar stays visible above the keyboard. Swiping through images on Android no longer exits the preview. Xiaomi devices on Android 17 use persistent notifications.
- **Codex** · Edit, pause or resume goals on Android and iOS. Untitled chats get a short title after the first successful text message. Fixed missing sessions, out-of-order messages, duplicate image prompts and lost permissions when reopening chats.
- **Workspaces and ACP** · Fixed missing workspace groups after switching Harness versions and problems opening existing folders or empty ACP workspaces. Mobile clients retain ACP permissions on refresh. Fixed OpenCode session resumption and history sync.
- **Harness 0.4.0-rc.1** · Updated history, attachments, queue recovery, workspace files, streaming search and session import while retaining 0.3 support. Android emulator tests passed on 0.4.0-rc.1 and 0.4.0-alpha.3 for creating and renaming a session over LAN, reading it over Relay and reconnecting automatically after a Server restart.
- **Desktop and Hive** · Workspaces sort by recent activity. Switching to DSH Go shows the pairing QR code. Codex and ACP upload referenced files before sending messages. Fixed WSL image loading and Hive selecting the wrong direct node when following a session.
- **Connection recovery** · Mobile clients try the last Host first, fall back to Relay after a disconnect and retry direct connections next time. P2P prioritizes interactive messages during large history transfers. Fixed missed network adapters on Windows with Hyper-V enabled.
- **Cross-device Agent sharing (optional)** · With [Agent Share](https://github.com/AkaraChen/agent-share), Claude Code and Codex run on the provider’s computer. File operations and commands run on the recipient’s computer under session permissions. Code and command output may reach the provider and model service. The Host allows the plugin to use `sshDevice` by default. Set `agentShareEnabled: false` to disable it. Cross-account sharing requires a separate, revocable grant from a multi-account Server supporting `agent-share-v1`.
- **Self-hosting** · Set `DSH_SERVER_WEBRTC_ENABLED=0` for Relay only. Set `DSH_SERVER_MAX_UPLOAD_BYTES` in bytes to limit TURN/Relay transfers to at most 1 GiB. Leave it unset to keep existing limits. LAN/P2P retains its 1 GiB limit.

## 升级说明 / Upgrade notes

建议同时升级 Client 和 Host。升级前请停止所有 Harness 进程并备份配置与凭据。使用新增的中继配置时，请一并升级自部署 Server。

Upgrade the Client and Host together. Stop all Harness processes and back up profiles and credentials first. Upgrade your self-hosted Server to use the new relay settings.

## 鸣谢 / Acknowledgments

感谢本版贡献者及参与反馈和测试的用户。Thank you to our contributors and everyone who reported issues or tested this release.

@canghai666x · @dreamfarer-space · @gcnyin · @gongfpp · @hairyfbot · @IosephusChen · @jsntcheng · @karlmoriaty · @little3tar · @ltmroberthk915 · @luojiyin1987 · @RamiNoodle733 · @rioyu123 · @rong5690001 · @Yubiao-Li · @zzalancelot
