# v0.6.13

Android versionCode **81** · iOS buildNumber floor **81** · HarmonyOS versionCode **1000232**

## 中文

- **DeepSeek Harness 0.4.0-rc.1** · 适配 0.4 的会话历史、附件读取、队列恢复、工作区文件和流式搜索，保留 0.3 兼容。已在同机桌面 Client 和官方 RC.1 Web Host 间验证 LAN 创建及重命名会话、Relay 读回，以及 Server 重启后自动重连并读回同一会话。
- **连接与重连** · 手机启动时优先查找最近连接的主机。断线后可快速回退到 Relay，新连接会重新尝试直连。P2P 传输大批历史记录时优先处理交互消息，减少等待。
- **移动端会话** · Android 和 iOS 在恢复订阅时会补齐缺失的回复片段，减少丢字和重复显示。修复平板布局、外接键盘 Enter 发送，以及 Android 预览图片时误滑回会话列表的问题。
- **附件与文件** · 聊天附件卡片显示上传进度，可直接取消。手机可打开会话主机上有权读取的 `/mnt/data` 文件，Android 文件预览支持选择其他应用打开。
- **Codex 与 ACP** · 桌面端发送消息前会先上传引用的文件。重新打开 Codex 会话时恢复权限设置，历史回放保留工具调用之间的回复。修复手机端 OpenCode 会话目录、续聊和历史状态同步问题。
- **桌面工作台与蜂巢** · 工作区按最近活动分组排序，侧栏布局变化时仍可切换和退出远程主机。修复蜂巢跟随会话时选错直连节点的问题。
- **跨账号 Agent 共享（可选）** · Remote 配合 [Agent Share](https://github.com/AkaraChen/agent-share)（`dsh-agent-share`）实现 Agent Runtime 与工作区解耦。Claude Code、Codex 等 Agent 在分享方的电脑上运行，文件读写和命令执行在使用方本机的 DSH 工作区完成，遵循当前会话权限。源码片段和命令输出可能传给分享方及模型服务。跨账号共享需单独授权插件通道，并使用支持 `agent-share-v1` 的多账号 Server，授权可随时撤销。
- **自部署 Server** · 设置 `DSH_SERVER_WEBRTC_ENABLED=0` 可只用 Relay。用 `DSH_SERVER_MAX_UPLOAD_BYTES` 调整 TURN/Relay 文件传输上限，单位为字节，最高 1 GiB。留空沿用原额度，LAN/P2P 上限仍为 1 GiB。

## English

- **DeepSeek Harness 0.4.0-rc.1** · Remote supports 0.4 history, attachments, queue recovery, workspace files and streaming search while retaining 0.3 compatibility. In a same-machine test, the desktop Client created and renamed a session on the official RC.1 Web Host over LAN, read it over Relay, then reconnected automatically and read the same session after a Server restart.
- **Connections** · Mobile startup checks the most recent Host first. After a disconnect, the app can fall back to Relay quickly and try a direct route again on the next connection. P2P prioritizes interactive messages during large history transfers.
- **Mobile chats** · Android and iOS recover missing reply fragments when subscriptions resume, reducing gaps and repeated text. Fixed tablet layouts, hardware Enter handling and accidental back navigation when swiping through images on Android.
- **Attachments and files** · Track and cancel uploads from attachment cards. Mobile clients can open files under `/mnt/data` when the session Host permits access. Android file previews now offer the system app chooser.
- **Codex and ACP** · Desktop uploads referenced files before sending a prompt. Codex restores permission settings when you reopen a session and preserves replies between tool calls in history. Fixed OpenCode working directories, session resumption and history synchronization on mobile.
- **Desktop and Hive** · Workspace groups are ordered by recent activity. Host switching and exit controls stay available as the sidebar changes. Hive now follows the correct directly connected node.
- **Cross-account Agent sharing (optional)** · Remote works with [Agent Share](https://github.com/AkaraChen/agent-share) (`dsh-agent-share`) to decouple the agent runtime from the workspace. Agents such as Claude Code and Codex run on the provider’s computer. File operations and commands run in the recipient’s local DSH workspace under the current session’s permissions. Code snippets and command output may reach the provider and the model service. Cross-account sharing requires explicit, revocable stream authorization and a multi-account Server supporting `agent-share-v1`.
- **Self-hosting** · Set `DSH_SERVER_WEBRTC_ENABLED=0` for Relay-only operation. Set `DSH_SERVER_MAX_UPLOAD_BYTES` in bytes to cap TURN/Relay file transfers at up to 1 GiB. Leave it unset to keep existing limits. LAN/P2P retains its 1 GiB limit.

## 升级说明 / Upgrade notes

建议同时升级 Client 和 Host。升级前请停止所有 Harness 进程并备份配置与凭据。使用新增的中继配置时，请一并升级自部署 Server。

Upgrade the Client and Host together. Stop all Harness processes and back up profiles and credentials first. Upgrade your self-hosted Server to use the new relay settings.

## 鸣谢 / Acknowledgments

感谢本版贡献者及参与反馈和测试的用户。Thank you to our contributors and everyone who reported issues or tested this release.

@canghai666x · @dreamfarer-space · @gcnyin · @hairyfbot · @jsntcheng · @karlmoriaty · @ltmroberthk915 · @luojiyin1987 · @RamiNoodle733 · @rioyu123 · @Yubiao-Li · @zzalancelot
