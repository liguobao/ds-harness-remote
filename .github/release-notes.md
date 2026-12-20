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

感谢参与本版开发、测试与反馈的贡献者。Thank you to everyone who contributed, tested and reported issues.

@gcnyin · @liguobao · @luojiyin1987 · @zzalancelot · @chengxuyuanXie · @dreamfarer-space · @karlmoriaty · @gongfpp · @ccch1mneyyy · @lzl19900514 · @ashishdhillon · @smmisha · @canghai666x · @YZz-S · @yuxuan-fan · @Chsw-CC · @exfps
