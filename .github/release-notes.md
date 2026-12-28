# v0.6.13

Android versionCode **81** · iOS buildNumber floor **81** · HarmonyOS versionCode **1000232**

## 中文

### 客户端

- **Android 与 iOS** · 聊天页新增收件箱和未读角标，支持管理 Codex 目标、取消附件上传、切换 HTML 预览与源码。在会话抽屉可确认归档 Codex 和 OpenCode 会话。点击 Markdown 中的文件链接可打开工作区预览。
- **手机与平板** · 会话列表可区分五种状态，聊天页显示历史同步和重连进度。修复右滑后会话抽屉无法点击的问题。
- **Android** · 工作区文件支持后台下载，可在收件箱查看进度、管理记录或用其他应用打开。
- **iOS** · 轻点下载即可将工作区文件加密保存到收件箱，并查看保存结果。终端键盘弹出时操作栏保持可见，加快加密握手。
- **HarmonyOS** · 与 Android、iOS 统一历史加载，每页最多 64 条消息。
- **桌面端** · 工作区按最近活动排序，也可拖动调整工作区和会话顺序，在 Codex 输入框键入 `/` 查看可用指令。切换到 DSH Go 时自动显示配对二维码。

### 跨端与自部署

- **会话** · 适配 Harness 0.4.0-rc.1，兼容 0.3。Codex 未命名会话首次发送文字成功后自动生成标题，修复消息错序、图片重复和 OpenCode 续聊问题。
- **工作区与会话** · 文件打不开时会提示文件缺失、权限不足或连接异常。重新打开 Codex 会话时会恢复权限设置。修复桌面端打开已有工作区、导入会话和识别 Windows Hyper-V 网络的问题。
- **连接与传输** · 加快手机重连和 LAN/P2P 大文件下载，断线后可回退到 Relay。
- **第三方插件授权** · Host 可按插件和流名称单独授权双向二进制流。Client 须指定目标设备，撤权后已打开的流随即关闭。
- **[Agent Share](https://github.com/AkaraChen/agent-share)** · Agent 在分享方运行，命令按会话权限在使用方执行。源码和输出可能传给分享方及模型服务。Host 默认允许该插件使用 `sshDevice`，可设 `agentShareEnabled: false` 关闭。跨账号共享需另行授权。
- **自部署 Server** · `DSH_SERVER_WEBRTC_ENABLED=0` 可仅用 Relay。`DSH_SERVER_MAX_UPLOAD_BYTES` 可调整 TURN/Relay 文件上限，最高 1 GiB。

## English

### Clients

- **Android and iOS** · Open the Inbox and see unread counts in chat, manage Codex goals, cancel uploads and switch between HTML preview and source. Archive Codex and OpenCode sessions from the session drawer after confirmation. Tap file links in Markdown to preview files in the workspace.
- **Phones and tablets** · The session list distinguishes five states. Chat shows history sync and reconnection progress. Fixed an issue where the session drawer stopped responding after a right swipe.
- **Android** · Download workspace files in the background. Track progress, manage records or open files in other apps from the Inbox.
- **iOS** · Tap once to save workspace files to encrypted storage in the Inbox and see whether the save succeeded. The terminal toolbar stays visible above the keyboard. Encrypted handshakes are faster.
- **HarmonyOS** · Chat history now loads up to 64 messages per page, matching Android and iOS.
- **Desktop** · Workspaces sort by recent activity. Drag to reorder workspaces and sessions. Type `/` in Codex to see available commands. Switching to DSH Go shows the pairing QR code.

### Cross-platform and self-hosting

- **Sessions** · Supports Harness 0.4.0-rc.1 and 0.3. Codex titles unnamed chats after the first successful text message. Fixed message ordering, duplicate images and OpenCode session resumption.
- **Workspaces and sessions** · File errors now distinguish missing files, denied access and connection failures. Codex restores permission settings when you reopen a session. Desktop fixes cover opening existing workspaces, importing sessions and detecting Windows Hyper-V networks.
- **Connections and transfers** · Faster mobile reconnection and large LAN/P2P downloads. Mobile clients can fall back to Relay after a disconnect.
- **Third-party plugin permissions** · Hosts can authorize bidirectional binary streams by plugin and stream name. Clients must specify the target device. Revoking access closes active streams.
- **[Agent Share](https://github.com/AkaraChen/agent-share)** · Agents run on the provider’s computer. Commands run on the recipient’s computer under session permissions. Code and output may reach the provider and model service. Set `agentShareEnabled: false` to disable the plugin’s default access to `sshDevice`. Cross-account sharing requires separate authorization.
- **Self-hosting** · Set `DSH_SERVER_WEBRTC_ENABLED=0` for Relay only. Use `DSH_SERVER_MAX_UPLOAD_BYTES` to set the TURN/Relay file limit up to 1 GiB.

## 升级说明 / Upgrade notes

建议同时升级 Client 和 Host。升级前请停止所有 Harness 进程并备份配置与凭据。使用新增的中继配置时，请一并升级自部署 Server。

Upgrade the Client and Host together. Stop all Harness processes and back up profiles and credentials first. Upgrade your self-hosted Server to use the new relay settings.

## 鸣谢 / Acknowledgments

感谢本版贡献者及参与反馈和测试的用户。Thank you to our contributors and everyone who reported issues or tested this release.

@canghai666x · @dreamfarer-space · @gcnyin · @gongfpp · @hairyfbot · @IosephusChen · @jsntcheng · @karlmoriaty · @little3tar · @ltmroberthk915 · @luojiyin1987 · @RamiNoodle733 · @rioyu123 · @rong5690001 · @Yubiao-Li · @zzalancelot
