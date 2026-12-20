# v0.6.12

Android versionCode **80** · iOS buildNumber floor **80** · HarmonyOS versionCode **1000231**

## 中文

- **自部署与多设备** · 扫码配对时至少一端须已登记在部署者账号下。可以同时连接多台 Host，撤销其中一台的配对后，再次连接它不会中断其他 Host。修复长设备名导致 Host 重启时无法加载信任记录的问题。
- **Host 与桌面** · 无界面 Host 可以重新授权原设备，保留设备身份。修复并发登录可能使新凭据失效的问题。Host 可在本地配置第三方 RPC 白名单。桌面新增任务通知，跳转失败时仍保留未读状态。
- **DSH Go 蜂巢（实验性）** · 支持单聊、群聊、分派任务和恢复 Codex、ACP 会话。修复跨模型提供商和旧版 Antigravity 历史遗漏。回复出错、被截断或成员中途移除时，任务可重新分派。
- **Agent 与移动端** · 新增 GitHub Copilot CLI 接入，改进 Antigravity 会话恢复和 Codex 子代理展示。Android 和 iOS 支持外接键盘回车发送、Bot 消息排队和高对比度主题。改进 Android 跨段选区，修复压缩期间发送新草稿无响应和附件缓存校验问题。
- **鸿蒙** · 新增 DS-Bot、队列操作和选中文字引用。切换会话时清除待发图片，返回列表或重连后继续遵守 Bot 发送限制。斜杠命令不再误入待发队列。

## English

- **Self-hosting and devices** · QR pairing requires at least one device already registered to the operator’s account. Retrying a revoked pairing leaves other Host connections intact. Fixed a startup failure when loading trusted devices with long names.
- **Host and desktop** · Reauthorize a headless Host without replacing its identity. Concurrent logins no longer invalidate fresh credentials. Hosts can configure a local allowlist for third-party RPCs. Desktop task notifications stay unread if navigation fails.
- **DSH Go Hive (experimental)** · Chat with individual agents or groups, assign tasks and resume Codex and ACP sessions. History now includes other Codex providers and older Antigravity sessions. Tasks remain available for reassignment after errors, truncated replies or member removal.
- **Agents and mobile** · Added GitHub Copilot CLI support and improved Antigravity session recovery and Codex subagent views. Android and iOS support hardware Enter to send, queued Bot messages and high-contrast themes. Fixed Android text selection across paragraphs, sending new drafts during compaction and attachment cache validation.
- **HarmonyOS** · Added DS-Bot, queue controls and quoting selected text. Switching conversations clears pending images. Bot send restrictions survive navigation and reconnects. Slash commands no longer appear in the prompt queue.

## 升级说明 / Upgrade notes

升级 Host 前请停止所有 Harness 进程并备份配置和凭据。覆盖安装鸿蒙 HAP 须沿用原签名证书。鸿蒙旧版草稿缺少归属信息，升级后保留在本地但不会自动填入会话。请在升级前保存所需内容。

Stop all Harness processes and back up profiles and credentials before upgrading the Host. Use the original signing certificate for HarmonyOS updates. Save any drafts you need before upgrading. Older HarmonyOS drafts remain on the device but cannot be restored automatically because they lack ownership information.

## 鸣谢 / Acknowledgments

感谢每一位写代码、补文档、审阅改动和复现问题的朋友。这个版本里，从手机上选中一段话交给 Agent，到让多台主机一起工作，都离不开大家的贡献。

From quoting a passage on a phone to working across multiple Hosts, these improvements came from people who wrote code and docs, reviewed changes and helped reproduce bugs. Thank you all.

| 贡献者 / Contributor | 贡献 / Contribution | PR |
| --- | --- | --- |
| @gcnyin | 接入 GitHub Copilot CLI，改进移动端跨段选区和外接键盘发送<br>GitHub Copilot CLI, multi-block text selection and hardware keyboard support | [#1040](https://github.com/liguobao/ds-harness-remote/pull/1040), [#1077](https://github.com/liguobao/ds-harness-remote/pull/1077), [#1086](https://github.com/liguobao/ds-harness-remote/pull/1086) |
| @dreamfarer-space | 让 Android 和鸿蒙用户能选中文字后引用给 Agent<br>Ask Agent quotes from selected text on Android and HarmonyOS | [#969](https://github.com/liguobao/ds-harness-remote/pull/969), [#1004](https://github.com/liguobao/ds-harness-remote/pull/1004) |
| @zzalancelot | 优化聊天流式显示，恢复桌面任务通知和移动端 Codex 历史<br>Smoother streaming replies, desktop task notifications and Codex history on mobile | [#1049](https://github.com/liguobao/ds-harness-remote/pull/1049), [#1051](https://github.com/liguobao/ds-harness-remote/pull/1051), [#1052](https://github.com/liguobao/ds-harness-remote/pull/1052) |
| @canghai666x | 显示模型重试进度，改进会话失败提示<br>Model retry progress and clearer session errors | [#1028](https://github.com/liguobao/ds-harness-remote/pull/1028) |
| @lzl19900514 | 为鸿蒙补齐 DS-Bot、排队和 Markdown 交互<br>DS-Bot, message queues and Markdown interactions on HarmonyOS | [#1083](https://github.com/liguobao/ds-harness-remote/pull/1083) |
| @chengxuyuanXie | 修复鸿蒙图片重复显示、文件链接和会话分组问题<br>Fixes for duplicate images, local file links and session grouping on HarmonyOS | [#1072](https://github.com/liguobao/ds-harness-remote/pull/1072), [#1073](https://github.com/liguobao/ds-harness-remote/pull/1073), [#1096](https://github.com/liguobao/ds-harness-remote/pull/1096) |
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
| @liguobao | 接入蜂巢房间，完善配对授权、跨端回归修复与 Android 端到端验收<br>Hive rooms, pairing authorization, cross-platform fixes and Android end-to-end testing | [#1057](https://github.com/liguobao/ds-harness-remote/pull/1057), [#1097](https://github.com/liguobao/ds-harness-remote/pull/1097), [#1101](https://github.com/liguobao/ds-harness-remote/pull/1101), [#1103](https://github.com/liguobao/ds-harness-remote/pull/1103) |

特别感谢 @dreamfarer-space 审阅了其他贡献者提交的 50 个 PR，也感谢 @margorita114514 为模型共享、Host 重新授权和鸿蒙等 6 个 PR 提供审阅意见。

Special thanks to @dreamfarer-space for reviewing 50 pull requests from fellow contributors and to @margorita114514 for reviewing six, including changes to model sharing, Host reauthorization and HarmonyOS.

感谢以下朋友报告问题、提供复现线索或提出功能建议。

Thank you to these contributors for bug reports, reproduction details and feature requests.

- **移动端与无障碍 / Mobile and accessibility** · @HUSTHKX ([#832](https://github.com/liguobao/ds-harness-remote/issues/832)) · @myshzzx ([#977](https://github.com/liguobao/ds-harness-remote/issues/977)) · @henry-hugo-zane ([#1036](https://github.com/liguobao/ds-harness-remote/issues/1036)) · @gcnyin ([#959](https://github.com/liguobao/ds-harness-remote/issues/959), [#966](https://github.com/liguobao/ds-harness-remote/issues/966), [#985](https://github.com/liguobao/ds-harness-remote/issues/985), [#1002](https://github.com/liguobao/ds-harness-remote/issues/1002))
- **网络与连接 / Networking and connectivity** · @JunKoProject ([#965](https://github.com/liguobao/ds-harness-remote/issues/965)) · @didyhu ([#993](https://github.com/liguobao/ds-harness-remote/issues/993)) · @YuanFen666 ([#826](https://github.com/liguobao/ds-harness-remote/issues/826)) · @Cavalier0410 ([#1066](https://github.com/liguobao/ds-harness-remote/issues/1066)) · @BD1CKD ([#1076](https://github.com/liguobao/ds-harness-remote/issues/1076))
- **Host 与工具 / Host and tooling** · @hairyf ([#989](https://github.com/liguobao/ds-harness-remote/issues/989)) · @swimmwatch ([#1023](https://github.com/liguobao/ds-harness-remote/issues/1023)) · @reflux-mow ([#1024](https://github.com/liguobao/ds-harness-remote/issues/1024)) · @Jetsly ([#1043](https://github.com/liguobao/ds-harness-remote/issues/1043)) · @VinciBeans ([#1044](https://github.com/liguobao/ds-harness-remote/issues/1044)) · @Minervaowl7 ([#1064](https://github.com/liguobao/ds-harness-remote/issues/1064)) · @Starsky16 ([#1065](https://github.com/liguobao/ds-harness-remote/issues/1065)) · @karlmoriaty ([#1074](https://github.com/liguobao/ds-harness-remote/issues/1074))
- **Agent 与模型共享 / Agents and model sharing** · @frankming123 ([#1018](https://github.com/liguobao/ds-harness-remote/issues/1018)) · @sharkisyou ([#1025](https://github.com/liguobao/ds-harness-remote/issues/1025), [#1026](https://github.com/liguobao/ds-harness-remote/issues/1026)) · @gcnyin ([#1038](https://github.com/liguobao/ds-harness-remote/issues/1038), [#996](https://github.com/liguobao/ds-harness-remote/issues/996))
