# Shared Mobile Core Guide for Agents (`packages/app-core`)

Android 与 iOS 共享应用代码、离线渲染器与测试；**改动影响两端**，提交前须确认 iOS 成立。Expo SDK 57 见 <https://docs.expo.dev/versions/v57.0.0/>；全局约束见 [AGENTS.md](../../AGENTS.md)。

- **平台守卫与时序**：禁假设 Android，用 `Platform.OS` 守卫 `ToastAndroid`、`FileSystem.StorageAccessFramework`、`expo-intent-launcher`、`NativeModules.DshRemoteDownloads` 与 `PermissionsAndroid`。`Modal.onDismiss` 仅 iOS 触发，关弹层后再开 picker 必等 dismiss 完成（复用 `modal-action-queue.ts` / `confirm-dialog.tsx`）。
- **身份与依赖**：`src/services/storage.ts` 按 `Platform.OS` 设 `platform` 并就地修正旧记录，禁写死 `'android'`，同步 `src/types.ts`。新增原生依赖须同步写入 `apps/android` 与 `apps/ios`。
- **渲染产物与安全**：`check`/`test` 会写 `src/generated/`（严格只读勘察直跑 `vitest run`）；无 `DSH_INTELLIGENT_UI_RENDERER_BUNDLE` 时 Intelligent UI 退化为禁用 stub。Mermaid 经禁网 CSP WebView 渲染后须白名单正则重建再交 `react-native-svg`（防 Android 闪退），`foreignObject` 仅 `javaScriptEnabled={false}` 全屏；PDF 禁脚本/外链/明文缓存；HTML 静态预览禁脚本、表单、导航、文件访问与外部资源（仅内联 CSS 和 `data:` 图片），并可切回源码；SVG 保持纯文本；Markdown 图仅复用授权 `workspaceFiles` 内存预览，禁本机路径与自动外链。
- **草稿、隔离与认证**：`composer-gate.ts` 可编辑性与 `connected` 解耦，非 `connected` 时 `sendMessage` 返 `'rejected'`（禁走清草稿的 `'kept'`）；`browse-memory` 按 Server/账号/Host identity 加密隔离，Bot 主输入框的文本草稿按 Bot 或群聊 ID 保存；外部打开经独立 `externalOpenRevision` 切回 Agent 模式，未知 Host/Session 报错不回退；扫码登录限点击触发、同源 `/api/v1/auth/` 且 `complete` 即停轮询。
- **DS-Bot、活动坞、取消与多语言**：取消统一查 `signal.aborted`；活动坞（`job/list|follow`）按当前 `sessionId` 只读订阅并在切换时取消。`BotRemoteClient` 绑连接代次并核对官方 Session catalog（禁建虚拟持久化会话），`/btw` 失败不退回普通 Prompt，卡片禁执行模型 HTML/JS，`src/vendor/ds-bot/` 保原样与 Apache-2.0。界面文案同步更新 `src/locales/` 全部 10 语言。
- **动效与响应式**：弹层与切换用 `src/ui/motion.ts`（含 reduced-motion 降级）与 `SheetModal`（遮罩淡入 + 不透明面板位移 + 退场保末次快照）；`src/ui/responsive.ts` 适配自动旋转与宽屏双栏（≥760 dp 启用内联 `HostSessionsDrawer`）。
- **自检**：`pnpm --filter @ds-harness-remote/app-core check` 与 `pnpm --filter @ds-harness-remote/app-core test`。
