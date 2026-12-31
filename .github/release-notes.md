# v0.7.0

Android versionCode **82** · iOS buildNumber floor **82** · HarmonyOS versionCode **1000233**

## 中文

### Android 与 iOS

- **DSH Grind 课堂** · 在手机上上传学习资料、开始课程、继续课堂对话，也可以导入和导出课程 JSON。单份上传资料上限为 32 MiB。
- **用量概览** · 在「应用中心」查看套餐余量、账户余额和会话 Token 用量。默认显示横向进度条，也可切换到列表。应用会记住显示偏好，并将用量数据加密缓存 30 分钟。
- **对话选项** · Harness、Codex 和 ACP 会话可以把文字选项整理成卡片。选择后可先检查草稿，再确认发送。Codex 的多道问题还可以翻页作答。
- **会话与设置** · 从会话抽屉的四宫格面板进入 DS Bot。设置页按功能分组。优化流式回复显示，修复当前会话完成后误报未读、移除主机后仍保留工作区收藏的问题。
- **Android 深色模式** · 系统导航栏随应用主题切换，修复屏幕底部出现白条的问题。

### 主机与自部署

- **Harness 0.4** · 执行主机（exec-host）会话在对应主机上读取工作区文件、查看 Git 状态和差异、上传文件。缺少执行主机服务时，Git 和上传操作会报错，不会回退到本机目录。此类会话暂不支持 Office 预览。
- **Cursor** · 可以发现只在 Cursor 桌面端打开过、尚无 CLI 会话的本地工作区，包括标准 JSON 格式的多根工作区。聊天历史仍由 ACP 提供。
- **远程工具** · 调用 `remote_send_message` 时指定 `mode: "steer"`，可在 Harness 当前回合的下一步补充指令。默认仍排队发送，ACP 不支持插话。
- **Hive 群聊** · 创建群聊时可为每位成员分别指定工作区、运行模式和是否先发言。无法自动选定工作区时，会提示手动选择。修复了查找 ACP 历史会话时遗漏后续页面的问题。
- **DSH Go** · 在电脑端 Remote 设置中展开「蜂窝模式」，开启「DSH Go 单聊历史与只读跟随」可恢复 Codex 单聊文字历史并跟随更新。默认关闭，开启后部分 Go 版本可能不显示群聊列表。
- **工作区下载** · LAN/P2P 直连可协商使用 2 MiB 或 4 MiB 的下载分块，连接旧版 Host 时沿用原有分块方式。
- **自部署 Server** · 设备凭据默认仍自授权起 30 天有效。设置 `DSH_SERVER_REFRESH_SLIDING_ENABLED=1` 后，每次成功轮换刷新令牌时续期 30 天。建议用 `DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS` 限制总有效期，留空则可持续续期。

## English

### Android and iOS

- **DSH Grind** · Upload study materials, start a course and pick up a classroom conversation on your phone. Import and export courses as JSON. Each upload is limited to 32 MiB.
- **Usage overview** · Open the App Center to check plan allowances, account balances and session token usage. Switch between the default horizontal bars and a list. The app remembers your preference and caches usage data in encrypted storage for 30 minutes.
- **Choice cards** · Harness, Codex and ACP chats can turn text options into cards. Review your draft before sending it. In Codex, you can also page through several questions before submitting your answers.
- **Sessions and settings** · Open DS Bot from the grid in the session drawer. Settings are grouped by function. Streaming replies render more efficiently. Finishing a turn in the open chat no longer adds an unread badge, and removing a host clears its workspace favorites.
- **Android dark mode** · The system navigation bar now follows the app theme, fixing a white strip at the bottom of the screen.

### Hosts and self-hosting

- **Harness 0.4** · Execution-host sessions now use the execution host for workspace files, Git status and diffs, and uploads. If the execution-host service is unavailable, Git and uploads fail without falling back to local paths. Office previews remain unavailable in these sessions.
- **Cursor** · Discover local folders opened in Cursor Desktop even before starting a CLI session, including multi-root workspaces defined in standard JSON. Chat history still comes from ACP.
- **Remote tools** · Set `mode: "steer"` in `remote_send_message` to give Harness instructions for the next step of the current turn. Messages still queue by default. ACP does not support steering.
- **Hive group chats** · When creating a room, you can set each member’s workspace and mode and choose who speaks first. If Hive cannot select a workspace automatically, it prompts you to choose one. Fixed a lookup issue that missed ACP sessions beyond the first page.
- **DSH Go** · In the desktop Remote settings, expand Hive mode and enable “DSH Go chat history and read-only updates” to restore and follow Codex direct chats. This option is off by default and may hide group chats in some Go versions.
- **Workspace downloads** · Direct LAN/P2P connections can negotiate 2 MiB or 4 MiB download chunks. Older hosts keep their existing chunk sizes.
- **Self-hosted Server** · Device credentials still expire 30 days after authorization by default. Set `DSH_SERVER_REFRESH_SLIDING_ENABLED=1` to renew them for 30 days on each successful refresh token rotation. Set `DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS` to cap the total lifetime. Leaving it blank allows indefinite renewal.

## 升级说明 / Upgrade notes

建议同时升级 Client 和 Host。升级前请停止所有 Harness 进程并备份配置与凭据。使用课堂功能时，请在 Host 上启用 `dsh-grind`，并确保 Remote 在 Grind 注册路由前加载。此前通过环境变量启用 DSH Go 单聊跟随的用户，升级后请在设置页重新开启并重连 DSH Go，无需重启 Host。使用滑动续期需升级自部署 Server。

Upgrade the Client and Host together. Stop all Harness processes and back up profiles and credentials first. For classroom features, enable `dsh-grind` on the Host and ensure Remote loads before Grind registers its routes. If you previously enabled DSH Go updates through an environment variable, re-enable the option in settings and reconnect DSH Go. No Host restart is needed. Upgrade your self-hosted Server to use sliding expiration.

## 鸣谢 / Acknowledgments

感谢本版贡献者及参与反馈和测试的用户。Thank you to our contributors and everyone who reported issues or tested this release.

@canghai666x · @Darvinini-Xray · @dreamfarer-space · @gcnyin · @gongfpp · @IosephusChen · @kasnars · @ltmroberthk915 · @luojiyin1987 · @Oscar-Williams · @XMbht · @zzalancelot
