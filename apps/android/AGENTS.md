# Android Guide for Agents

Android 原生壳与 Gradle 专属规范。全局约束见 [AGENTS.md](../../AGENTS.md)，共享移动端规范见 [packages/app-core/AGENTS.md](../../packages/app-core/AGENTS.md)，命令与功能见 [README.md](README.md)。

- **禁 Expo Go**：依赖 `react-native-webrtc` 与原生模块，须用 Development Build 或原生 APK；Release APK 内嵌 Hermes JS bundle。
- **手动 Gradle 旧 bundle 陷阱**：改 `packages/**` 后先跑 `pnpm --filter './packages/**' -r build`。手动调 `:app:assembleRelease` 前必先执行 `pnpm --filter @ds-harness-remote/android run clean:js-bundle`（否则 `createBundleReleaseJsAndAssets` 忽略 `node_modules` 并复用旧 bundle），验收以 APK 内 `assets/index.android.bundle` 哈希变化为准。
- **改后必重建 APK**：[`plugins/with-remote-foreground-service.js`](plugins/with-remote-foreground-service.js)、[`plugins/remote-foreground-service/`](plugins/remote-foreground-service) 与 [`modules/remote-transport/`](modules/remote-transport)（`RemoteWebSocketBinary` 单帧 ≤65,535 B）。
- **前台服务与入口**：`RemoteForegroundService` 与 `PARTIAL_WAKE_LOCK` 按连接代次串行隔离，仅在连接及 ≤3 次后台重连期间持有；旧代次禁停新连接，常驻通知不等同息屏持续联网。OAuth 回调限 `dshremote://oauth`，不接 DSH-Go 配对链接。
