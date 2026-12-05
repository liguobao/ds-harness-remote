# Shared Mobile Core Guide for Agents (`packages/app-core`)

Android 与 iOS 共享应用代码、离线渲染器脚本与测试；**改动同时影响两端**，提交前须确认 iOS 成立。Expo SDK 57 核对 <https://docs.expo.dev/versions/v57.0.0/>；全局约束见 [AGENTS.md](../../AGENTS.md)。

- **平台分支与时序**：禁假设 Android，用 `Platform.OS` 守卫 `ToastAndroid`、`FileSystem.StorageAccessFramework`、`expo-intent-launcher`、`NativeModules.DshRemoteDownloads` 与 `PermissionsAndroid`。RN `Modal.onDismiss` 仅 iOS 触发，关弹层后再开 picker 必等 dismiss 完成（复用 `modal-action-queue.ts` / `confirm-dialog.tsx`），否则 UIKit 静默不弹。
- **设备身份与依赖**：`src/services/storage.ts` 按 `Platform.OS` 设 `platform` 并就地修正旧记录，禁写死 `'android'`，同步 `src/types.ts`。本包 `dependencies` 仅放纯 JS 库（peer 对齐由契约门禁校验）；新增原生依赖须同步加入 `apps/android` 与 `apps/ios`。
- **离线渲染与产物**：`src/generated/` 由 `check`/`test` 自动生成（严格只读勘察直跑 `vitest run`）；无 `DSH_INTELLIGENT_UI_RENDERER_BUNDLE` 时 Intelligent UI 退化为禁用 stub。Mermaid 经禁网 CSP WebView 渲染后须白名单正则重建再交 `react-native-svg`（防 Android 原生闪退），`foreignObject` 仅 `javaScriptEnabled={false}` 全屏；PDF 禁脚本/外链/明文缓存；Markdown 图仅复用授权 `workspaceFiles` 内存预览，不读本机路径、不自动外链。
- **数据面、草稿、DS-Bot 与多语言**：仅接官方 Typert、`codex.app.*`、`agent.acp.*`、`plugin.route.call`（禁 ApiProxy）；取消统一查 `signal.aborted`。`composer-gate.ts` 可编辑性与 `connected` 解耦，非 `connected` 时 `sendMessage` 返 `'rejected'`（禁走清草稿的 `'kept'`）；`browse-memory` 按 Server/账号/Host identity 加密隔离（Bot 草稿仅内存）；外部打开未知 Host/Session 显式报错不回退；扫码登录限点击触发、校验同源 `/api/v1/auth/` 并于 `complete` 即停轮询。`BotRemoteClient` 绑连接代次、核对官方 Session catalog（禁建虚拟持久化会话），`/btw` 失败不退回普通 Prompt，卡片禁执行模型 HTML/JS，`src/vendor/ds-bot/` 保上游原样与 Apache-2.0。界面文案同步更新 `src/locales/` 全部 9 语言。
- **自检**：`pnpm --filter @dsh-remote/app-core check`、`pnpm --filter @dsh-remote/app-core test`。
