# iOS Guide for Agents

本目录仅承载 iOS 原生工程、config plugin、WidgetKit 与签名配置；共享应用规范见 [packages/app-core/AGENTS.md](../../packages/app-core/AGENTS.md)，完整构建与 Xcode Cloud 说明见 [docs/ios-build-and-release.md](../../docs/ios-build-and-release.md)。

- **原生工程已提交**：`apps/ios/ios/` 供 Xcode Cloud 直接构建。**禁裸跑 `expo prebuild -p ios`**（缺 `--no-clean` 会删 `ci_scripts/` 并重置 `project.pbxproj` 签名与版本）；统一用 `APPLE_TEAM_ID=857C9KMARL pnpm --dir apps/ios run generate:ios` 并检查 `git diff apps/ios/ios`。
- **pbxproj 版本手改**：`generate:ios` 只同步 `Info.plist`，`apps/ios/ios/DSHRemote.xcodeproj/project.pbxproj` 的 `MARKETING_VERSION` 与 `CURRENT_PROJECT_VERSION` 须手动同步 Debug 与 Release 两个配置块。
- **原生依赖与安全**：新增 `expo-*` 或原生依赖后改 `apps/ios/package.json`、跑 `generate:ios`、`cd apps/ios/ios && pod install` 并提交 `Podfile.lock`。`EXPO_PUBLIC_*` 会内联进 JS bundle 禁放密钥；禁 `git add -f` 提交 `Pods/`、`build/`、`.xcode.env.local` 或签名材料。
- **Config Plugin 与自检**：`with-ios-scene-lifecycle` 模板变化抛错防 iOS 27 启动 trap，禁删检查；`scripts/hermesc-with-globals.sh` 保可执行位（插件顺序与 `generate:ios` 由契约门禁校验）。最低 iOS 16.4；提交前跑 `pnpm --filter @dsh-remote/app-core check && test`、`pnpm --dir apps/ios check` 与 `git status --short apps/ios/ios`。
