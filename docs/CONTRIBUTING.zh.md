# 参与 ds-harness-remote 贡献

[English](../.github/CONTRIBUTING.md)

感谢你关注并参与 `ds-harness-remote`！无论你是反馈 Bug、完善文档与多语言、在不同设备上实测，还是提交 Pull Request，本文档都会介绍本仓库的结构、本地验证方式以及协作边界。

职责分工：[`AGENTS.md`](../AGENTS.md)（及移动端 [`packages/app-core/AGENTS.md`](../packages/app-core/AGENTS.md)、[`apps/android/AGENTS.md`](../apps/android/AGENTS.md)、[`apps/ios/AGENTS.md`](../apps/ios/AGENTS.md)）定义架构约束与任务完成标准；本文档提供本地执行命令与最小验证矩阵；`.github/workflows/` 负责实际 CI 强制校验。全部文档入口与待办路线见 [`docs/README.md`](README.md) 与 [`docs/TODO.md`](TODO.md)。

## 参与方式与仓库范围

- **反馈问题与功能建议**：仓库已关闭空白 Issue（`blank_issues_enabled: false`），请使用 [`.github/ISSUE_TEMPLATE/`](../.github/ISSUE_TEMPLATE/) 下的中英文表单模板提交。
- **完善文档与多语言**：补充使用说明、同步翻译或完善排查指引。
- **跨平台实测反馈**：在真实的 Desktop、Web、Android、iOS、HarmonyOS、TUI 或自部署 Server 环境中验证体验与边界场景。
- **提交代码与测试**：修复缺陷、增强协议与状态机测试覆盖，或在仓库边界内实现新功能。

### 本仓库包含的内容

| 目录 | 说明 |
| --- | --- |
| `packages/plugin` | DeepSeek Harness Remote Host 插件、本地工作区入口、Remote Agent Tools 与 `ds-harness-remote` CLI |
| `packages/tui` 与 `packages/tui-plugin` | 独立发布的 `ds-harness-remote-tui` Host 组合包（`packages/tui`）及未发布的开发与契约校验包（`packages/tui-plugin`） |
| `packages/{protocol,crypto,p2p,webrtc,client-core}` 与 `packages/protocol/fixtures/` | 共享线协议 schema、Noise 加密、WebRTC 传输、客户端核心与一致性测试向量 |
| `packages/app-core`、`apps/android`、`apps/ios` | Android 与 iOS 共用的 React Native / Expo 应用核心（`packages/app-core`）及双端原生壳工程 |
| `apps/harmony` | HarmonyOS 原生客户端（ArkTS + ArkWeb WebRTC），独立于 pnpm workspace 构建 |
| `apps/server` | 单账号最小自部署 Server（Noise/Control 盲转发、可选 WebRTC/TURN、密文 Relay 与 Docker/Compose） |
| `apps/browser` | Chrome/Edge MV3 启动器扩展 |

### 明确不在本仓库范围内

- 本仓库**不包含**多账号 Server、Remote Web 会话 UI、Admin 前后端、数据库/迁移/队列以及 Kubernetes/Terraform 配置。[`docs/server.md`](server.md) 仅用于记录完整站点的协议与接口设计，不代表 `apps/server` 已实现其中全部能力。

## 环境要求与快速开始

### 基础工具链

- **Node.js `^24.22.3 || >=26.13.1`**（由 `packages/tui/package.json` `engines` 声明；CI 使用 `24.22.3`）
- **`pnpm@9.15.4`**（已在根 `package.json` 的 `packageManager` 字段声明；Node 24 可用 `corepack enable`，Node 26+ 或未预装 Corepack 的环境请直接安装 `pnpm@9.15.4`，如 `npm install -g pnpm@9.15.4`）
- `.npmrc` 配置了 `node-linker=hoisted`，以兼容 Windows 路径长度限制。

克隆后先按锁文件安装依赖并构建共享包：

```bash
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
```

根目录 `package.json` 作为 DSH Desktop 的 GitHub 安装边界，**刻意不设置 `scripts`**；日常构建、检查和测试均通过 `pnpm -r` 或 `pnpm --filter` 执行。

### 各端与子包补充说明

- **Host 插件（`packages/plugin`）**：可执行 `pnpm --filter ./packages/plugin build`、`check`、`test`（按路径过滤可避免匹配到同名为 `ds-harness-remote` 的根 `package.json`）。详见 [`packages/plugin/README.md`](../packages/plugin/README.md) 与 [`docs/plugin-integration.md`](plugin-integration.md)。
- **TUI 包（`packages/tui` 与 `packages/tui-plugin`）**：两者包名同为 `ds-harness-remote-tui`，使用 `pnpm --filter` 时**必须按路径过滤**（如 `pnpm --filter ./packages/tui-plugin check` / `test`）；`./packages/tui` 不含 `scripts`。详见 [`packages/tui/README.md`](../packages/tui/README.md)。
- **自部署最小 Server（`apps/server`）**：独立验证前请先构建 `@ds-harness-remote/protocol`；切勿提交 `apps/server/data/` 或 `.env`。详见 [`apps/server/README.zh.md`](../apps/server/README.zh.md)（[English](../apps/server/README.md)）。
- **移动端（`packages/app-core`、`apps/android`、`apps/ios`）**：共享源码、离线渲染器脚本与单测均位于 `packages/app-core`（详见 [`packages/app-core/AGENTS.md`](../packages/app-core/AGENTS.md)）；修改共享包后请先重编 `./packages/**`。
  - **Android**：原生构建需 JDK 17 与 Android SDK。因依赖 `react-native-webrtc` 与原生模块，**不支持 Expo Go**，须使用 Development Build 或原生 APK。详见 [`apps/android/README.md`](../apps/android/README.md) 与 [`apps/android/AGENTS.md`](../apps/android/AGENTS.md)。
  - **iOS**：原生构建需 macOS 与 Xcode。`apps/ios/ios/` 原生工程**已提交入库**供 Xcode Cloud 构建，重生成必须运行 `pnpm --dir apps/ios run generate:ios`（内置 `--no-clean`），切勿直接运行裸 `expo prebuild --platform ios`（会删除 `ci_scripts/` 并重置团队与版本配置）。详见 [`apps/ios/AGENTS.md`](../apps/ios/AGENTS.md) 与 [`docs/ios-build-and-release.md`](ios-build-and-release.md)。
- **HarmonyOS（`apps/harmony`）**：独立于 pnpm workspace，需安装包含 API 26 SDK 的 DevEco Studio（`ohpm`、`hvigorw`）。打开工程前请先在仓库根目录生成共享终端资源：
  ```bash
  node packages/app-core/scripts/build-terminal.mjs apps/harmony/entry/src/main/resources/rawfile/terminal.html
  ```
  未签名/签名构建与真机烟测流程见 [`docs/harmony-client.md`](harmony-client.md)。

## 构建、验证矩阵与受跟踪产物

### 按改动范围的最小验证矩阵

日常开发与提交前按改动影响范围选择最小充分验证，无需每次修改都执行全仓生产构建：

| 修改范围 | 前置依赖 | 最小必需验证命令 | 条件 / CI 触发项 |
| --- | --- | --- | --- |
| 纯文档 / Markdown（含 `locale/README.*.md`） | 无（零依赖） | `node scripts/check-repository-contracts.mjs --manifests-only`、`git diff --check` | 仅触发 `repository-contracts.yml`（`ci.yml` 跳过 `**.md` 与 `docs/**`） |
| Host Plugin（`packages/plugin`、`locale/*.json`） | 已有共享包 `dist/`（未建先跑 `pnpm --filter './packages/**' -r build`） | `pnpm --filter ./packages/plugin build`、`pnpm --filter ./packages/plugin check`、`pnpm --filter ./packages/plugin test`、`pnpm exec oxlint --type-aware --quiet packages/plugin`、`node scripts/verify-dsh-plugin.mjs`、`node scripts/check-repository-contracts.mjs`，按下方「受跟踪生成产物」流程核对 `dist/{index,client.github}.js` | 涉及打包配置、条件编译（`NODE_ENV`）、内联依赖或运行时依赖时，另跑 `NODE_ENV=production pnpm --filter ./packages/plugin build`、`node scripts/verify-dsh-plugin.mjs`、`DSH_TEST_RELEASE_BUNDLE=1 pnpm --dir packages/plugin exec vitest run tests/host-websocket-origin.test.ts`、`node scripts/verify-packed-webrtc.mjs` 并复核产物一致性；凭据锁/迁移测试已包含在完整 Plugin 测试中，仅 Linux XFS 专项验证或故障定位时单跑 |
| 共享协议与传输包（`packages/{protocol,crypto,p2p,webrtc,client-core}`、`packages/protocol/fixtures/`） | `pnpm --filter './packages/**' -r build` | 受影响共享包 `check`/`test`、`pnpm --filter ./packages/plugin check`、`pnpm --filter ./packages/plugin test`、`pnpm exec oxlint --type-aware --quiet packages`、`node scripts/verify-dsh-plugin.mjs`、`node scripts/check-repository-contracts.mjs`，按下方流程核对 `dist/{index,client.github}.js` | 修改 `packages/{protocol,crypto,p2p,webrtc,client-core}` 触发 `ci.yml` `android-apk` 与 `ios-build`（单独修改 `packages/protocol/fixtures/` 不触发原生构建）；改 `protocol` 另跑 `@ds-harness-remote/server` 与 `@ds-harness-remote/app-core` 的 `check`/`test`；涉及打包配置、条件编译或内联/运行时依赖时另跑生产构建、`DSH_TEST_RELEASE_BUNDLE=1 pnpm --dir packages/plugin exec vitest run tests/host-websocket-origin.test.ts` 与 `verify-packed-webrtc.mjs` |
| 共享移动端（`packages/app-core`） | 已有共享包 `dist/` | `pnpm --filter @ds-harness-remote/app-core check`、`pnpm --filter @ds-harness-remote/app-core test`、`pnpm --filter @ds-harness-remote/android check`、`pnpm --dir apps/ios check`、`pnpm exec oxlint --type-aware --quiet packages/app-core apps/android apps/ios`、`node scripts/check-repository-contracts.mjs` | 触发 `ci.yml` `android-apk` 与 `ios-build`；Node 测试不替代真机验证 |
| Android 原生壳（`apps/android`） | 已有共享包 `dist/` | `pnpm --filter @ds-harness-remote/android check`、`pnpm --filter @ds-harness-remote/app-core test`、`pnpm exec oxlint --type-aware --quiet apps/android`、`node scripts/check-repository-contracts.mjs` | 触发 `ci.yml` `android-apk`；改原生模块或手动 Gradle 构建须重建 APK |
| iOS 原生壳（`apps/ios`） | 已有共享包 `dist/` | `pnpm --dir apps/ios check`、`pnpm --filter @ds-harness-remote/app-core test`、`pnpm exec oxlint --type-aware --quiet apps/ios`、`node scripts/check-repository-contracts.mjs`、`git status --short apps/ios/ios` | 触发 `ci.yml` `ios-build`；改原生配置/依赖须跑 `generate:ios` + `pod install` |
| HarmonyOS（`apps/harmony`） | 改终端资源先跑 `build-terminal.mjs` | `pnpm exec vitest run apps/harmony/tests`、`node apps/harmony/scripts/check-i18n.mjs`、`node apps/harmony/scripts/bump-version.mjs --check` | `ci.yml` `quality` 自动执行上述 3 项；原生 HAP 仅在自托管 `harmony-hap.yml` 运行 |
| Server / Browser / TUI（`apps/server`、`apps/browser`、`packages/tui*`） | `apps/server` 先建 `@ds-harness-remote/protocol` | 对应包 `build`/`check`/`test`（TUI 用 `./packages/tui-plugin`）、`pnpm exec oxlint --type-aware --quiet <改动目录>`、`node scripts/check-repository-contracts.mjs` | 受 `check-repository-contracts.mjs` 依赖与隔离契约约束 |
| CI、脚本、打包与锁文件（`.github/workflows/`、`scripts/`、`package.json`、`pnpm-lock.yaml`、`patches/`） | `pnpm install --frozen-lockfile` | 完整 `quality` 序列（已含 `check-repository-contracts.mjs` 及自测）；改非 `zsh` `*.sh` 运行 `shellcheck -S warning <script.sh>` | 改 `ci.yml`/`package.json`/`pnpm-lock.yaml`/`patches/` 同时触发 `android-apk` 与 `ios-build` |

### 完整本地验证（与 CI `quality` 顺序一致）

跨多包大改动或发版前，按以下与 `.github/workflows/ci.yml` `quality` 对齐的完整顺序验证：

```bash
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js
pnpm -r check
pnpm exec oxlint --type-aware --quiet packages apps scripts
# 如修改受跟踪的非 zsh *.sh 脚本且已安装 shellcheck：
# shellcheck -S warning <script.sh>
node scripts/verify-dsh-plugin.mjs
node scripts/check-repository-contracts.mjs
node --test scripts/check-repository-contracts.test.mjs
pnpm -r test
pnpm exec vitest run apps/harmony/tests
node apps/harmony/scripts/check-i18n.mjs
node apps/harmony/scripts/bump-version.mjs --check
NODE_ENV=production pnpm --workspace-concurrency=1 -r build
git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js
node scripts/verify-dsh-plugin.mjs
DSH_TEST_RELEASE_BUNDLE=1 pnpm --dir packages/plugin exec vitest run tests/host-websocket-origin.test.ts
node scripts/verify-packed-p2p.mjs
node scripts/verify-packed-webrtc.mjs
```

- 全仓生产构建必须附加 `--workspace-concurrency=1`，避免移动端构建步骤与插件打包并发竞争。
- 上述 `git diff --exit-code` 假设处于干净的已提交状态（如 CI checkout）；本地修改插件或共享包后，请先暂存或提交预期产物更新，再按下方流程验证无二次漂移。
- `node scripts/verify-packed-p2p.mjs` 在工作区外离线安装 `packages/p2p` 的 npm 包，验证零运行时依赖、类型声明和 ESM 收发。
- `node scripts/verify-packed-webrtc.mjs` 会在临时目录对根包与 `packages/plugin` 执行 `npm pack` 并生产安装，需在已构建 `./packages/**` 且可执行 `npm install` 的环境下运行。

### 受跟踪生成产物与忽略文件

- **必须随源码同步重编并提交（区分 CI 与本地校验基准）**：修改 `packages/plugin` 或其内联共享包（`packages/{protocol,crypto,p2p,webrtc,client-core}`）后，必须运行 `pnpm --filter './packages/**' -r build` 并通过 `node scripts/verify-dsh-plugin.mjs`。
  - **CI 干净工作区**：`git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js` 对比工作区与已提交 `HEAD`，确保构建无漂移。
  - **本地提交前**：预期产物更新会改变工作区，先 `git add packages/plugin/dist/index.js packages/plugin/dist/client.github.js` 暂存（或随源码提交），再用 `git diff --cached --stat -- packages/plugin/dist/` 核对暂存区仅含预期更新；随后重跑构建（涉及打包配置、条件编译或内联/运行时依赖时跑 `NODE_ENV=production pnpm --filter ./packages/plugin build`）并用 `git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js` 确认工作区相对暂存区无二次漂移。
- **不要提交的忽略文件**：`packages/plugin/dist/client.js`（构建产物且会被 `verify-dsh-plugin.mjs` 校验，但已被 `.gitignore` 忽略）、`packages/app-core/src/generated/`、`apps/server/data/`、`.env`、`apps/harmony/build-profile.local.json5`、`*.hap`、`*.tgz`、`artifacts/` 与 `docs/screenshots/`。
- **清单与仓库契约**：根 `package.json`、`dsh-plugin.json`、子包边界及受跟踪产物规则统一由 [`scripts/check-repository-contracts.mjs`](../scripts/check-repository-contracts.mjs) 与 [`scripts/verify-dsh-plugin.mjs`](../scripts/verify-dsh-plugin.mjs) 校验。

## 测试规范与可选检查

- **测试框架与发现机制**：pnpm workspace 内的 TypeScript/JavaScript 包统一使用 **Vitest** 默认发现机制（不设独立 `vitest.config.*`）；`packages/tui-plugin` 的 `test` 脚本执行 `node scripts/verify-bundle.mjs`；仓库契约自测使用 `node --test scripts/check-repository-contracts.test.mjs`。
- **按包局部验证**：开发时可执行 `pnpm --filter <包名或路径> check` 与 `pnpm --filter <包名或路径> test`。注意：`packages/app-core` 的 `check`/`test` 会自动串联 `build:renderers` 与 `verify:workspace`；`packages/plugin` 的 `build`/`check`/`test` 均前置执行 `verify-version-sync.mjs`。
- **平台专项与可选检查**：
  - CI 的 `xfs-refresh` 任务会在 Linux loopback XFS 文件系统上运行 `pnpm --dir packages/plugin exec vitest run tests/server-credentials.test.ts tests/identity-store.test.ts`，用于验证 V2 硬链接刷新锁。
  - 测试预算与编写边界见 [`AGENTS.md`](../AGENTS.md#test-policy)；多变体用例优先用 [`scripts/test-scenarios.mjs`](../scripts/test-scenarios.mjs) 组织为隔离场景矩阵。

## 代码风格与仓内约定

本仓库采用轻量级编辑器基线与静态检查，不额外引入格式化工具或 Git hooks：

- **编辑器与换行约定**：[`.editorconfig`](../.editorconfig) 统一 UTF-8、LF 换行、2 空格缩进、末尾换行与尾随空白清理，并对 `*.md`、`*.patch`、`packages/plugin/dist/*.js` 和 `Makefile` 设有专项覆盖。[`.gitattributes`](../.gitattributes) 强制 `*.sh` 脚本保持 LF，并保留受跟踪插件产物与 `*.patch` 的空白豁免。
- **TypeScript 与 React 静态检查**：[`.oxlintrc.json`](../.oxlintrc.json) 配置了类型感知 **Oxlint**（`oxlint` + `oxlint-tsgolint`），通过 `pnpm exec oxlint --type-aware --quiet packages apps scripts` 运行。`error` 级规则阻断 `react/rules-of-hooks`、`typescript/no-floating-promises`、`typescript/no-misused-promises`（`checksVoidReturn.attributes: false`）与一组精选核心正确性规则（如 `no-debugger`、`no-unreachable`、`no-dupe-keys`）；`react/exhaustive-deps` 与 `eslint/no-unused-vars`（忽略 `_` 前缀）为 `warn`。检查会自动忽略生成产物、第三方与原生工程目录（如 `dist/`、`generated/`、`vendor/`、`apps/harmony/`、`packages/protocol/fixtures/` 等），并在 `**/tests/**`、`*.test.ts(x)` 与 `scripts/transport-bench/**` 中放宽 `react/rules-of-hooks` 与 `typescript/no-misused-promises`（完整配置见 [`.oxlintrc.json`](../.oxlintrc.json)）。
- **未配置的工具**：本仓库依然**未配置** ESLint、Prettier、Biome、`commitlint` 或 Husky Git hooks。静态检查由严格 TypeScript（`tsconfig.base.json` 启用 `strict: true`，`packages/app-core` 另启用 `noUncheckedIndexedAccess: true`）、Oxlint、ShellCheck（针对受跟踪的非 `zsh` `*.sh` 脚本）与仓库自定义校验脚本共同承担。

修改代码时请保持与所在子树现有风格一致，避免顺带格式化无关文件：

- **Node / ESM TypeScript**（`packages/{plugin,protocol,crypto,p2p,webrtc,client-core}`、`apps/{server,browser}`）：2 空格缩进、单引号、无行尾分号、尾随逗号、相对导入显式写 `.js` 扩展名（`NodeNext`）。
- **移动端 TypeScript**（`packages/app-core`、`apps/{android,ios}`）：2 空格缩进、无行尾分号、省略相对导入扩展名（Expo TypeScript 解析规则）。
- **HarmonyOS ArkTS**（`apps/harmony/entry/src/**/*.ets` 及配套 `.mjs` 脚本）：2 空格缩进、单引号、保留行尾分号、显式类型注解。
- **编码与空白**：遵循 [`.editorconfig`](../.editorconfig) 与 [`.gitattributes`](../.gitattributes)（文本文件统一保存为无 BOM UTF-8），提交前可执行 `git diff --check` 检查行尾空白与冲突标记。

涉及线协议变更时，请同步更新 [`docs/protocol.md`](protocol.md)、`packages/protocol`、`packages/protocol/fixtures/` 与相关消费端，不要另建平行契约。

## 文档与多语言同步

### 文档规范

- 根目录仅保留 `README.md` 和 `AGENTS.md` 两份 Markdown 文件。英文贡献指南放在 `.github/CONTRIBUTING.md`，中日文 README、中文贡献指南与专题文档放在 [`docs/`](README.md)，设计文档放在 [`docs/design/`](design/README.md)。
- 禁止将临时验收记录、本机地址、构建哈希、性能采样、调试日志或验收截图提交入库；需要附截图时请直接上传到 GitHub PR 描述框作为附件。
- [`docs/CHANGELOG.md`](CHANGELOG.md) 仅记录用户可感知变化与贡献者信息，普通贡献 PR 无需提前编写发版条目。

### 多语言文件位置与校验方式

| 模块 | 路径 | 语言数与校验方式 |
| --- | --- | --- |
| 移动端共享 UI（Android / iOS） | `packages/app-core/src/locales/` | 10 种语言；`Messages` 类型由 `zh-CN.ts` 派生，其余 9 份通过 `satisfies Messages` 或 `i18n.ts` 中的类型化 `messageCatalogs` 在 `tsc --noEmit` 编译期强制键与参数对齐。如修改 Android 前台服务通知文案，请同步检查 `apps/android/plugins/with-remote-foreground-service.js`。 |
| Host 插件注入 UI | `packages/plugin/src/client-locale.ts` | 4 种语言（`en`、`zh`、`ru`、`uk`），由 TypeScript 编译期校验键完整性。 |
| 插件市场元数据 | `locale/` 与 `packages/plugin/locale/` | 5 种语言（`en`、`ja`、`ru`、`uk`、`zh`），含 `*.json` 与 `README.*.md`。由 `scripts/check-repository-contracts.mjs`（`repository-contracts.yml` 与 `ci.yml`）强制校验两处目录文件集合与字节完全一致。 |
| HarmonyOS 客户端 | `apps/harmony/entry/src/main/ets/services/I18n.ets` | 2 种语言（中/英），由 `node apps/harmony/scripts/check-i18n.mjs` 强制校验。 |
| 浏览器扩展 | `apps/browser/_locales/*/messages.json` | 2 种语言（中/英），人工保持同步。 |

## 提交、PR 与 CI 流程

1. **基于最新 `main` 切分分支**：建议 Fork 仓库（或在独立分支/worktree）基于最新上游 `main` 开发，确保单个 PR 聚焦单一目标。跨多包或协议级大改动建议先提 Issue 讨论，或拆分为可独立合入的小 PR。
2. **提交信息**：仓库没有强制 commitlint 校验，历史提交普遍采用 Conventional Commits 风格（如 `feat(plugin): ...`、`fix(app-core): ...`、`docs: ...`、`refactor(server): ...`），中英文皆可，清晰说明意图即可。
3. **PR 描述**：写明背景或根因、核心改动点、关联 Issue（`Closes #...` / `Refs #...`），并如实列出实际运行过的本地检查命令与未验证范围。切勿在代码、注释、日志或截图中暴露 Token、私钥、配对二维码、对话 Prompt 或个人本机路径。

### GitHub Actions CI 说明

以下说明仓库 workflow 实际运行的任务（最终合入以维护者审查与检查结果为准）：

- **[`.github/workflows/repository-contracts.yml`](../.github/workflows/repository-contracts.yml)** 在**全部** `push` 与 `pull_request` 上触发（无路径过滤，纯 Markdown 与 `docs/**` PR 同样运行），零依赖执行 `node scripts/check-repository-contracts.mjs --manifests-only`，校验根清单、子包边界、`locale/` 字节一致性、`app-core` peers、iOS 插件顺序/`generate:ios` 与受跟踪产物卫生。
- **[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)** 在 `push` 与 `pull_request` 时触发，并配置了 **`paths-ignore: ["**.md", "docs/**"]`**（纯 Markdown 或 `docs/**` PR 跳过该工作流）。
  - 代码或配置变更会运行：`changes`（变更路径检测）、`quality`（构建、dist 差异校验、类型检查、Oxlint 类型感知检查、非 `zsh` `*.sh` 脚本 ShellCheck、`verify-dsh-plugin.mjs`、全量静态架构契约 `check-repository-contracts.mjs` 及自测、workspace 测试、HarmonyOS Node 契约/多语言/版本检查、生产构建、产物复验与 release-bundle WebSocket Origin 测试、`verify-packed-webrtc.mjs`）、`xfs-refresh`（Linux XFS 凭据刷新锁测试）以及 `plugin-package`（`.tgz` 与浏览器扩展打包）。
  - 路径触发任务：`android-apk`（触发路径：`apps/android/**`、`packages/{app-core,client-core,crypto,protocol,p2p,webrtc}/**`、`patches/**`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.github/workflows/ci.yml`；PR 仅编译 `arm64-v8a`）与 `ios-build`（同共享路径外加 `apps/ios/**`；macOS 无签名编译，不依赖 Apple 凭据，fork PR 也可运行）。
  - 上游 `main` 的 `quality` 和 `plugin-package` 默认使用 GitHub 托管机器。手动运行可选 `linux_runner=self-hosted`，自动 push 可设置仓库变量 `CI_LINUX_RUNNER=self-hosted`。自托管机器需具备 `self-hosted`、`linux`、`x64` 标签并安装 ShellCheck 和 zip。
  - Android APK 默认由 GitHub 托管机器编译。仅手动运行上游 `main` 的 CI 并选择 `android_runner=haru-harmony` 时，开放时段内才使用 Haru。Haru 需安装 Android SDK 和对应 NDK，忙碌或离线时任务会排队。PR、其他分支、fork、变更检测、XFS 专项和 iOS 构建使用 GitHub 托管机器。
  - [Haru Android E2E](../.github/workflows/haru-e2e.yml) 自动验收和手动默认选用 `android_target=checkout`，从目标提交编译 APK，在一次性手机模拟器上运行并在结束后销毁，已有设备不参与。手动选 `physical` 仅接受已安装应用的在线真机，缺少真机时失败。手动选 `auto` 依次尝试已安装应用的真机、已安装应用的手机模拟器和一次性模拟器。已有设备只在临时用户下测试，不替换原 APK。报告区分设备类型和 APK 来源，模拟器通过不代表真机通过。
    - 每次验收从 npm 官方 registry 按发布时间解析 `@deepseek-ai/dsh` 最近的两个不同版本（含预发布版），固定版本后串行运行两个独立 job；解析失败或不足两版时失败。两版使用同一 Remote 提交、隔离的 DSH runtime 与 `DSH_HOME`，分别完成全部验收及清理，一版失败不取消另一版。报告分别列出 DSH 版本，只有两版全部通过才算整体通过。
    - `runner=auto` 在带 `dsh-e2e` 标签的 Linux x64 自托管机器中调度。可用 `haru-harmony` 或 `ds-harness-wsl` 单独验收机器。先为 runner 服务账号配置已授权的 Codex CLI、`dsh-e2e` 技能和 ADB，指定机器跑通 `checkout` 后再添加共享标签。CLI 可位于服务 PATH、`~/.local/bin`、`$CODEX_HOME/bin`（默认 `~/.codex/bin`）或 nvm 默认 Node 目录。
    - 一次性模拟器依赖 Docker、KVM、已缓存的 `haru_android.py` 指定镜像和 ADB 公钥。用 Android SDK 的 `sdkmanager --sdk_root="$HOME/.cache/dsh-haru-android/sdk" 'system-images;android-35;default;x86_64'` 预装手机系统镜像。缺少可用设备或模拟器启动失败时，验收会报错。
  - 工作流在提交任务前检查北京时间。23:00 到次日 09:00，Linux CI 使用 GitHub 托管，Haru E2E 跳过设备验收，HarmonyOS HAP 构建会报告 runner 不可用。可在开放时段重跑失败的 HAP 任务。23:00 前已排队的自托管任务仍可能在 23:00 后分配。
- **[`.github/workflows/harmony-hap.yml`](../.github/workflows/harmony-hap.yml)** 仅在上游仓库的自托管 `harmonyos` runner 上通过手动触发或发布调用执行，不会自动在 fork PR 上运行。

### CI 失败排查与复验闭环

1. **定位失败 job 与 step**：通过 PR Checks 页面或 `gh pr checks <PR>` 查看失败 job 及具体报错 step（必要时用 `gh run view <run-id> --log-failed` 拉取日志）。
2. **本地复现**：在本地直接执行失败 step 对应的同一条命令复现问题，不凭猜测反复推送补丁。
3. **归因判断**：核对报错文件与本次 `git diff`，确认是否由本次改动引起；若是外部环境或上游既有故障，明确记录失败日志与依据，不得静默忽略，也不得删测、跳测或放宽检查。
4. **最小复验再推送**：修复后在本地重跑失败命令及最小验证矩阵中的受影响项，复核 `git diff` 干净后再提交推送。
5. **明确区分验证状态**：汇报与 PR 描述中须区分**本地验证通过**（本机命令通过）、**CI 待完成**（已推送但 Actions 尚未跑完）与**CI 验收通过**（最新提交的全部必需 Checks 已绿），并如实标明未验证的原生平台。

## 安全与隐私边界

- **端到端加密与可见元数据**：业务会话载荷、Prompt、模型输出、工具输入输出、审批、工作区源码及文件传输均通过 `Noise_IK_25519_ChaChaPoly_SHA256` 端到端加密，前提是服务端在首次接入时如实分发设备身份公钥（信任模型见 [`docs/end-to-end-encryption.md`](end-to-end-encryption.md)），在此前提下信令/中继服务端无法解密内容。即使如此，服务端仍可见账号与设备归属、`deviceId`、角色、显示名、公开身份密钥、在线状态、连接时间、`connectionId`、协商能力与网络路径、IP 地址、WebRTC 信令与 ICE candidate，以及中继帧的大小、方向与时序等元数据。请勿将端到端加密表述为“服务端看不到任何信息”。浏览器启动器的隐私边界见 [`docs/PRIVACY.md`](PRIVACY.md)。
- **诊断信息脱敏**：Token、私钥、配对码、二维码、Prompt、源码与本机个人路径均禁止写入日志或公开发布到 Issue / PR。
- **安全漏洞上报**：**请勿在公开 Issue 或 Pull Request 中披露安全漏洞详情或可利用 PoC。** 请先查看仓库的 [Security 页面](https://github.com/liguobao/ds-harness-remote/security)，如已启用私密漏洞报告入口请优先通过该入口提交；若页面尚未提供私密提报入口，请勿公开贴出利用细节，可先在 Issue 中仅简短联系维护者约定私密沟通渠道后再提供完整复现信息。

## 版本发布与许可证

- **维护者发布**：正式版本号升级、npm 发布、GitHub Release、Docker 镜像、Android APK 与 HarmonyOS 未签名 HAP 均由维护者在上游仓库通过 `v*` tag 和 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 统一执行（iOS 签名与 TestFlight 分发由 Xcode Cloud 负责，见 [`docs/ios-xcode-cloud.md`](ios-xcode-cloud.md)）。普通功能或修复 PR 请勿擅自修改各包版本号或在根目录执行 `npm publish`。
- **开源协议**：本仓库采用 [MIT License](../LICENSE)（`Copyright (c) 2026 DSH Remote contributors`）。部分引入的上游组件保留原有协议（例如 [`packages/app-core/src/vendor/ds-bot/`](../packages/app-core/src/vendor/ds-bot/README.md) 遵循 Apache-2.0）。
