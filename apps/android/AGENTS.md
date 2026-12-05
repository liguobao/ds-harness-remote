# Android Guide for Agents

本目录仅承载 Android 原生壳与 Gradle 构建；全局约束见 [AGENTS.md](../../AGENTS.md)，共享移动端规范见 [packages/app-core/AGENTS.md](../../packages/app-core/AGENTS.md)，功能与命令见 [README.md](README.md)。

- **禁 Expo Go**：因依赖 `react-native-webrtc` 与本地原生模块，须用 Development Build 或原生 APK；Release APK 内嵌 Hermes JS bundle。
- **手动 Gradle 复用旧 bundle 陷阱**：改 `packages/**` 后先跑 `pnpm --filter './packages/**' -r build`。`createBundleReleaseJsAndAssets` 以 `apps/android` 为根并排除 `node_modules`，手动二次 `:app:assembleRelease` 会误判最新并复用旧 bundle；手动调 Gradle 前必先跑 `pnpm --filter @dsh-remote/android run clean:js-bundle`（`android`/`build` 脚本已自动清理），验收以 `assets/index.android.bundle` 哈希变化为准（Hermes 中文为 UTF-16LE）。
- **改后必重建 APK 的原生模块**：[`plugins/with-remote-foreground-service.js`](plugins/with-remote-foreground-service.js)、[`plugins/remote-foreground-service/`](plugins/remote-foreground-service)（`RemoteForegroundService`、下载、ProcessText、`RemoteKeyboardInsetsModule`）与 [`modules/remote-transport/`](modules/remote-transport)（`RemoteWebSocketBinary` 单帧 ≤65,535 B）。
- **前台服务与入口边界**：`RemoteForegroundService` 与 `PARTIAL_WAKE_LOCK` 按连接代次串行隔离，仅在连接及 ≤3 次后台重连期间持有；已建链每 25s 与回前台跑加密 `harness.transport.describe`（5s 超时）；旧代次禁停新连接，断线禁重放 Prompt/审批/终端输入，通知不等同息屏持续联网。OAuth 回调限 `dshremote://oauth`，不接 DSH-Go 配对链接。
