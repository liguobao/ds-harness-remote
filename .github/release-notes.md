# v0.6.9

Android versionCode **77** · iOS buildNumber floor **77** · HarmonyOS versionCode **1000228**

## 中文

- **智能体协作** · 手机上可以开关远程 Host 的智能体团队协作。DS-Bot 适配 0.4.1，支持交互卡片、侧边对话、后台任务和统一收件箱。
- **工作区与文件** · 可输入远程路径、浏览目录并新建文件夹。安装了 `git-worktree` 插件的 Host 可为已注册的 Git 仓库创建工作树。Codex 项目支持重命名、排序和移除。智能体交付的文件会直接显示在聊天中。
- **ACP 与 Codex** · 新增 Kimi Code 后端。两端插件升级后，Remote Agent Tools 可在 ACP 工作区创建会话、发送文字任务、等待结果和分页读取历史。ACP 长会话历史加载更快，会话名称保存在 Host 上。Codex 回到前台或重连后会补齐已完成的回复，并修复了从指定回复创建分支时选错轮次的问题。
- **移动端会话** · 刷新后保留置顶会话和已处理的审批结果，跨智能体移交时，交接卡片默认展开，方便直接查看来源和上下文。刚发送消息时可避免误触停止。修复了自动化任务的暂停、筛选和定时规则编辑问题。
- **登录与外观** · Android 和 iOS 支持在同一部手机上用 QQ 登录，可隐藏离线主机。外观设置提供 10 种配色，默认靛蓝。聊天排版可用一组预设统一调整字号、行距和字距。Android 任务胶囊显示会话标题，iOS 修复了归档会话闪退和切换 DS-Bot 会话后屏幕变暗的问题。
- **连接与传输** · 桌面和移动客户端会自动查找目标 Host 的网关，网关变更后可重新选路。直连与中继切换更可靠，会员经中继上传单个文件的上限提高至 100 MiB，大型工作区文件可分块下载。
- **Host 与兼容性** · 适配 DeepSeek Harness 0.2.3-alpha.3。修复 DSH Go 重置配对后的登录、Windows 离线重连和 Linux musl 环境下的 WebRTC 崩溃。此版本移除了 VS Code 扩展。

## English

- **Agent collaboration** · Toggle agent teams on a remote Host from your phone. DS-Bot 0.4.1 brings interactive cards, side chats, background tasks, and a unified inbox.
- **Workspaces and files** · Enter a remote path, browse directories, or create a folder in the workspace picker. Hosts with the `git-worktree` plugin can create worktrees for registered Git repositories. Codex projects can be renamed, reordered, or removed. Files presented by an agent appear directly in chat.
- **ACP and Codex** · Kimi Code is now a built-in backend. With both plugins updated, Remote Agent Tools can create ACP sessions, send text prompts, wait for results, and page through conversation history. Long ACP conversations load faster, and the Host remembers their names. Codex fills in finished replies when you return or reconnect. Forking from a specific reply now uses the correct turn.
- **Mobile conversations** · Pinned sessions and approval decisions survive a refresh. Agent handoff cards open expanded so you can read the source and context immediately. A short delay after sending prevents accidental stops. Pausing and filtering automations and editing their schedules now work correctly.
- **Sign-in and appearance** · Android and iOS support same-device QQ sign-in and hiding offline Hosts. Choose from 10 color palettes (indigo by default) and use a chat typography preset to adjust text size, line height, and letter spacing together. Android task capsules show the conversation title. On iOS, fixes address crashes when archiving chats and screen dimming after switching DS-Bot sessions.
- **Connections and transfers** · Desktop and mobile clients discover the target Host’s gateway and can find it again after a route change. Switching between direct and relay connections is more reliable. Members can upload up to 100 MiB per file over the relay, and large workspace files can download in chunks.
- **Host compatibility** · Added support for DeepSeek Harness 0.2.3-alpha.3. Fixes cover sign-in after a DSH Go pairing reset, offline recovery on Windows, and WebRTC crashes on musl-based Linux systems. This release removes the VS Code extension.

## 升级说明 / Upgrade notes

建议同时升级客户端和 Host。升级 Host 前请停止所有 Harness 进程并备份配置与凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。

Upgrade the client and Host together. Before upgrading the Host, stop all Harness processes and back up profiles and credentials. Sign the HarmonyOS HAP with the original certificate to update an existing installation.

## 贡献者 / Contributors

感谢 / Thanks to @abworks-dev, @corejetuo924762, @dreamfarer-space, @Fei2411, @gcnyin, @gongfpp, @kimmywork, @liguobao, @ljqwstc, @luojiyin1987, @neumyor, @smith, @vccddd.
