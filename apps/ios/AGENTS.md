# iOS Guide for Agents

iOS 原生壳与签名配置规范。共享应用规范见 [packages/app-core/AGENTS.md](../../packages/app-core/AGENTS.md)，构建与 Xcode Cloud 见 [docs/ios-build-and-release.md](../../docs/ios-build-and-release.md)。

- **禁裸跑 prebuild**：`apps/ios/ios/` 已提交供 Xcode Cloud 使用；裸跑 `expo prebuild -p ios` 会删 `ci_scripts/` 并重置 `project.pbxproj` 签名与版本。统一用 `APPLE_TEAM_ID=857C9KMARL pnpm --dir apps/ios run generate:ios` 并检查 `git diff apps/ios/ios`。
- **pbxproj 版本手改**：`generate:ios` 只更新 `Info.plist`，`apps/ios/ios/DSHRemote.xcodeproj/project.pbxproj` 的 `MARKETING_VERSION` 与 `CURRENT_PROJECT_VERSION` 须手动同步 Debug 与 Release。
- **原生依赖与密钥**：新增原生依赖后改 `apps/ios/package.json`、跑 `generate:ios`、在 `apps/ios/ios` 跑 `pod install` 并提交 `Podfile.lock`。`EXPO_PUBLIC_*` 内联进 JS bundle，禁放密钥。
- **Plugin 与自检**：`with-ios-scene-lifecycle` 模板抛错防 iOS 27 启动 trap，禁删检查；`scripts/hermesc-with-globals.sh` 保可执行位；最低 iOS 16.4；提交前跑 `pnpm --dir apps/ios check` 与 `git status --short apps/ios/ios`。
