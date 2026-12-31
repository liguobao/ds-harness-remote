# v0.7.0

Android versionCode **82** · iOS buildNumber floor **82** · HarmonyOS versionCode **1000233**

## 中文

### 新功能

- **移动端应用中心** · 在 Android 和 iOS 会话抽屉点四宫格，即可进入 DS Bot、DSH Grind 课堂和用量概览。
- **DSH Grind 课堂** · 上传教材，和 AI 老师规划课程、看白板讲解、答题练习。支持继续课堂对话和导入导出课程。
- **用量概览** · 查看 Codex、Claude 套餐余量、DeepSeek 官方账户余额和会话 Token 用量。会话详情也能直接查看额度与余额。
- **对话选项卡片** · Harness、Codex 和 ACP 支持点选答案、确认后发送。Codex 还支持多题翻页作答。
- **DSH Go 与 Hive** · 可在电脑端「蜂窝模式」开启 Codex 单聊历史与只读跟随。创建群聊时可为成员分别选择工作区、运行模式，并指定谁先发言。
- **工作区与远程工具** · 自动发现 Cursor 桌面端打开过的本地工作区。Harness 0.4 执行主机支持工作区文件、Git 差异和上传。远程工具可给执行中的 Harness 任务补充指令。
- **自部署** · Server 可选开启设备凭据自动续期。DSH Web 隧道支持自建 hostc 的非默认 HTTPS 端口。

### 体验与修复

移动端设置按功能分组，优化流式回复、历史加载和直连下载。修复未读通知错乱，以及部分第三方插件请求在 Remote 模式下误在本机执行的问题。

## English

### New features

- **Mobile App Center** · Tap the grid in the Android or iOS session drawer to open DS Bot, DSH Grind or the usage overview.
- **DSH Grind** · Upload study materials, plan a course with an AI tutor, follow whiteboard lessons and take quizzes. Resume classroom chats and import or export courses.
- **Usage overview** · Check Codex and Claude plan allowances, your DeepSeek account balance and session token usage. Session details also show allowances and balances.
- **Choice cards** · Select answers in Harness, Codex and ACP chats and review them before sending. Codex also supports paging through multiple questions.
- **DSH Go and Hive** · Enable Codex direct chat history and read-only updates in desktop Hive settings. When creating a group chat, choose each member’s workspace and mode and who speaks first.
- **Workspaces and remote tools** · Discover local folders opened in Cursor Desktop. Harness 0.4 execution hosts support workspace files, Git diffs and uploads. Remote tools can send new instructions to a running Harness task.
- **Self-hosting** · The Server now offers optional sliding expiration for device credentials. DSH Web tunnels support nonstandard HTTPS ports on self-hosted hostc Workers.

### Improvements and fixes

Mobile settings are grouped by function. Streaming replies, history loading and direct downloads are more efficient. Fixed incorrect unread notifications and a bug that could run third-party plugin requests locally in Remote mode.

## 升级说明 / Upgrade notes

升级前请停止所有 Harness 进程并备份配置与凭据，建议同时升级 Client 和 Host。使用课堂需在 Host 启用 `dsh-grind`，先加载 Remote。此前通过环境变量启用 DSH Go 单聊跟随的用户，请在设置中重新开启并重连。

Stop all Harness processes and back up profiles and credentials before upgrading the Client and Host together. For classes, enable `dsh-grind` on the Host and load Remote first. If you used an environment variable for DSH Go updates, enable them again in settings and reconnect.

## 鸣谢 / Acknowledgments

感谢本版贡献者及参与反馈和测试的用户。Thank you to our contributors and everyone who reported issues or tested this release.

@canghai666x · @Darvinini-Xray · @dreamfarer-space · @gcnyin · @gongfpp · @IosephusChen · @kasnars · @ltmroberthk915 · @luojiyin1987 · @Oscar-Williams · @XMbht · @zzalancelot
