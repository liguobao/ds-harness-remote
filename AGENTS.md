# Repository Guide for Agents

全局硬约束与执行门禁。目录、构建与校验命令见 [CONTRIBUTING.zh.md](docs/CONTRIBUTING.zh.md)，专题见 [docs/README.md](docs/README.md)；清单、跟踪产物、locale 同步与静态隔离/白名单由 CI 门禁执行。

## 任务完成门禁

按「理解约束 → 修改代码 → 本地验证 → 提交 → CI 验证 → 修复闭环」执行。验证命令复用 [CONTRIBUTING.zh.md](docs/CONTRIBUTING.zh.md) 与 `.github/workflows/`，按影响范围选择最小充分验证，不要求每次全仓构建：

1. **改前核对**：按文末「修改前必读文档」先读对应专题规范，识别受影响的包、平台与依赖。
2. **改后验证**：按影响范围执行契约检查、类型检查、相关测试、lint 与必要构建；涉及插件或共享包时确认生成产物同步更新；涉及移动端时区分 Node 单测与真实原生验证。
3. **提交前复核**：检查最终 `git diff`，排除无关修改、遗漏文件与意外生成产物；不得忽略已知失败，亦不得通过删除测试、跳过测试或放宽检查使 CI 通过。
4. **PR 与 CI 闭环**：PR 创建后核查 CI 结果，定位并修复本次改动引起的失败，避免重复提交未经验证的补丁；无法执行的检查必须明确说明原因与未验证范围，不得虚报验证结果。

## 范围与构建陷阱

- 自部署 Server（`apps/server`）**每个实例仅支持一个 Web 登录账号**，支持[多设备扫码配对](docs/device-pairing-v1.md)。Host 与 Client 至少一端须已登记在部署者配置的 `DSH_SERVER_ACCOUNT` 下且未被撤销。禁止创建独立的 `device_only` 账号或接管其他账号的设备。每次配对仅授权本次确认的 Host 与 Client。
- 禁实现 Remote Web 会话 UI 与 Admin。[docs/server.md](docs/server.md) 仅作完整站点设计。
- 仅自部署 Server（`apps/server`）的部署配置允许新增环境变量，其他场景禁止新增环境变量。新增配置项必须接入现有配置管理机制，面向用户的功能开关须在对应设置页提供入口。
- 不硬编码版本或构建号，以各包 manifest 与 lockfile 为准。
- `pnpm --filter` 对 `packages/plugin`、`packages/tui`、`packages/tui-plugin` 须用路径（与根包或彼此重名）。
- Fresh clone 或改共享包后先跑 `pnpm --filter './packages/**' -r build`；全仓生产构建必加 `--workspace-concurrency=1`；改插件或共享包后同步重编并提交 `packages/plugin/dist/{index,client.github}.js`。
- npm 发布仅在 `packages/plugin` 执行，禁根目录 `npm publish`；外部原生 WebRTC 探测必带 `ELECTRON_RUN_AS_NODE=1` 并拒 Electron。

## 安全、加密、身份与权限不变量

- **加密与零明文**：线协议以 [docs/protocol.md](docs/protocol.md)、`packages/protocol` 与 `packages/protocol/fixtures/` 为准，变更同步 schema、`packages/protocol/fixtures/` 与消费端。业务仅经 `Noise_IK_25519_ChaChaPoly_SHA256` 传输；明文、未知 `connection`、错 target、重放与 identity 不匹配均 fail-closed，Server membership 与 Host 本地 trusted peer 须同时成立。
- **Server 盲转发**：`apps/server` 零解密盲转发，refresh 丢响应恢复不落明文 bearer、拒祖先且不撤现凭据。
- **禁重放与脱敏**：`AdaptiveTransport` 仅重试精确 `4001 / CONNECTION_FAILED` 并重握 Noise；Client GET 遇 `401` 至多刷新一次，严禁重放 mutation、Prompt、审批或终端输入；`/compact` 遇 `unconfirmed` 与 `remote_download_file` 遇 `unknown` 禁重提。Token、私钥、配对码、二维码、Prompt、源码、隐私路径与工具/终端输出禁写日志。
- **身份隔离与锁**：凭据按 Server origin 与 Host/Client 角色隔离，迁移禁静默覆盖或另建身份；V2 硬链接刷新锁不按时间抢锁（升/降级前停全部 Harness）；`4003` 停抢占。DSH-Go 扫码配对新建的 Host 仅限 `inbound-only`，禁止在该 Host 安装实例中创建 Client 身份。
- **监听与自身保护**：Plugin 禁公网监听，仅受限 loopback / RFC1918 / 同链路 IPv6 临时监听，凭一次性票据并随父连接回收；出站预览禁公网、CONNECT 与通用 TCP 转发。Host 控制路由限 loopback `/ds-harness-remote`；远程通道严禁修改、停用、卸载或更新 Remote 自身及所属 bundle，启动禁误禁他人 `dsh-remote`。
- **数据面与受限写入**：Harness 仅用官方 `TypertGateway`（禁重开 ApiProxy），`harness.transport.describe` 仅认 `gateway/arguments-invalid`；审批限单次允许/拒绝（禁 `allow_session` / `allow-always`）。禁通用 fs 写与远程桌面 RPC（仅登记的七类受限写入）。CodeX/ACP 保持独立数据面与纯内存投影，禁写 DSH `SessionStore`/Workspace/Harness 日志，禁猜 adapter 或降级；共享终端受 `terminal.enabled` 控制并绑设备归属与单连接输入权。

## Test Policy

- 预算聚焦协议、加密/身份/重放、鉴权/锁/迁移、fail-closed/allowlist/异步压缩与传输状态机；禁纯展示 UI、文案或源码字符串匹配单测，多变体用 `scripts/test-scenarios.mjs` 矩阵。

## 修改前必读文档

修改下列领域前，必须先阅读对应规范文档：

- **线协议 / Schema / `packages/protocol/fixtures/`**：[docs/protocol.md](docs/protocol.md)
- **传输 / 网络 / 加密 / 控制面恢复 / DSH Web**：[docs/network.md](docs/network.md)、[docs/end-to-end-encryption.md](docs/end-to-end-encryption.md)、[docs/design/control-recovery.md](docs/design/control-recovery.md)、[docs/design/dsh-web-lan.md](docs/design/dsh-web-lan.md)、[docs/dsh-web-client.zh.md](docs/dsh-web-client.zh.md)
- **Host 插件 / 路由白名单 / 受限写入 / 自升级 / `/compact` / 终端 / 会话传输 / Remote Tools**：[docs/design/plugin/functional-design.md](docs/design/plugin/functional-design.md)、[docs/session-transfer.md](docs/session-transfer.md)、[docs/remote-tools.md](docs/remote-tools.md)
- **凭据 / 迁移 / V2 刷新锁 / 设备配对**：[docs/plugin-integration.md](docs/plugin-integration.md)、[docs/device-pairing-v1.md](docs/device-pairing-v1.md)
- **ACP / CodeX 后端**：[docs/acp-remote.md](docs/acp-remote.md)、[docs/codex-remote.md](docs/codex-remote.md)
- **移动端（Android / iOS / HarmonyOS）**：[packages/app-core/AGENTS.md](packages/app-core/AGENTS.md)、[apps/android/AGENTS.md](apps/android/AGENTS.md)、[apps/ios/AGENTS.md](apps/ios/AGENTS.md)、[docs/harmony-client.md](docs/harmony-client.md)、[docs/ios-build-and-release.md](docs/ios-build-and-release.md)、[docs/intelligent-ui-android.md](docs/intelligent-ui-android.md)、[docs/design/DESIGN.md](docs/design/DESIGN.md)
- **自部署 Server / TUI / 浏览器扩展 / 安装脚本 / 兼容基线**：[apps/server/README.zh.md](apps/server/README.zh.md)、[packages/tui/README.md](packages/tui/README.md)、[docs/PRIVACY.md](docs/PRIVACY.md)、[docs/installation.zh.md](docs/installation.zh.md)、[docs/compatibility.zh.md](docs/compatibility.zh.md)（完整索引见 [docs/README.md](docs/README.md)）
- **文档卫生与 TODO 约束**：临时验收、地址、日志、构建哈希与调试截图禁入库或堆入文档；[docs/TODO.md](docs/TODO.md) 仅记待办与已知限制（保留未修的 Metro `@noble/hashes/crypto.js` fallback 待办）。
