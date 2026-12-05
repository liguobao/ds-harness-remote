# Repository Guide for Agents

全局硬约束与按需索引。目录结构、构建验证命令与贡献流程见 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)；文档总索引见 [docs/README.md](docs/README.md)。清单边界、跟踪产物、locale 字节同步及静态隔离/白名单由 `scripts/check-repository-contracts.mjs`、`scripts/verify-dsh-plugin.mjs`、`scripts/verify-packed-webrtc.mjs` 与 CI 门禁执行。

## 范围与构建陷阱

- 不硬编码版本或构建号，以各包 `package.json`、`dsh-plugin.json`、`apps/android/app.json` 与 `pnpm-lock.yaml` 为准。
- 禁实现多账号 Server、Remote Web 会话 UI、Admin 与数据库/队列；[docs/server.md](docs/server.md) 仅作完整站点设计，不代表 `apps/server` 已实现。
- `pnpm --filter` 对 `packages/plugin`、`packages/tui`、`packages/tui-plugin` 须用路径（与根包或彼此重名）。
- Fresh clone 或改共享包后先跑 `pnpm --filter './packages/**' -r build`；全仓生产构建必加 `--workspace-concurrency=1`；改插件或共享包后必重编并提交 `packages/plugin/dist/{index,client.github}.js`。
- npm 发布仅由 Release 在 `packages/plugin` 执行，禁根目录 `npm publish`；`apps/server` 独立验证前先建 `@dsh-remote/protocol`；外部原生 WebRTC 探测必带 `ELECTRON_RUN_AS_NODE=1` 并拒绝 Electron。

## 安全、加密、身份与权限不变量

- **加密与零明文控制面**：线协议以 [docs/protocol.md](docs/protocol.md)、`packages/protocol` 与 `fixtures/` 为准，变更同步 schema、`fixtures/` 与消费端。业务仅经 `Noise_IK_25519_ChaChaPoly_SHA256`（48 KiB 分片 / 4 MiB 上限）传输；明文、未知 `connection`、错 target、重放与 identity 不匹配均 fail-closed，Server membership 与 Host 本地 trusted peer 须同时成立。`apps/server` 仅盲转发（零解密），refresh 丢响应恢复不落明文 bearer、拒祖先且不撤现凭据。
- **禁重放与脱敏**：`AdaptiveTransport` 仅重试精确 `4001 / CONNECTION_FAILED` 并重握 Noise；Client GET 遇 `401` 至多刷新重试一次，严禁重放 mutation、Prompt、审批或终端输入；`/compact` 遇 `unconfirmed` 与 `remote_download_file` 遇 `unknown` 禁重提。Token、私钥、配对码、二维码、Prompt、源码、隐私路径与工具/终端输出禁写日志。
- **身份隔离与凭据锁**：默认凭据根 `$DSH_HOME/ds-harness-remote`，按 Server origin 与 Host/Client 角色隔离。迁移禁静默覆盖或另建身份；V2 硬链接刷新锁不按时间抢锁（升/降级前停全部 Harness）；`4003` 映射 `CONNECTION_REPLACED` 停抢占；DSH-Go 配对限 Host 本地扫码与 `inbound-only`，禁建 Client 角色。
- **监听与自身保护**：Plugin 禁公网监听，仅白名单内的受限 loopback / RFC1918 LAN / 经复核 Linux 同链路 IPv6 临时监听，凭一次性票据并随父连接回收；Host 出站预览禁公网、CONNECT 与通用 TCP 转发。Host 控制路由限 loopback `/ds-harness-remote`；远程通道严禁修改、停用、卸载或更新 Remote 自身及所属 bundle，启动仅自动禁用自有 `@dsh-remote/plugin`、禁误禁他人 `dsh-remote`。
- **数据面与受限写入**：Harness 仅用官方 `TypertGateway`（禁重开 ApiProxy），每连接独占 owner Peer；`harness.transport.describe` 探测仅认 `gateway/arguments-invalid`；审批限单次允许/拒绝（禁 `allow_session` / `allow-always`）。禁通用 fs 写或任意远程桌面 RPC，仅允许登记的七类受限写入。CodeX（`codex.app.*`）与 ACP（`agent.acp.*`）保持独立数据面与纯内存投影，禁写 DSH `SessionStore`、Workspace 库或 Harness 日志，禁猜 adapter 或降级。共享终端受 `terminal.enabled` 控制并绑设备归属与单连接输入权。

## Test Policy

- 测试预算聚焦协议、加密/身份/重放、鉴权/锁/迁移、fail-closed/allowlist/异步压缩与传输状态机；禁纯展示 UI、文案或源码字符串匹配单测，禁 `skip`/`exclude`，多变体用 `scripts/test-scenarios.mjs` 矩阵；Node 单测不替代移动端原生验证。

## 文档与按需索引

- 临时验收、地址、日志、构建哈希与调试截图禁入库或堆入文档；`docs/CHANGELOG.md` 只写用户可见变化；`docs/TODO.md` 保留未修的 Metro `@noble/hashes/crypto.js` fallback 待办。
- 按需索引：移动端 [packages/app-core/AGENTS.md](packages/app-core/AGENTS.md) / [apps/android/AGENTS.md](apps/android/AGENTS.md) / [apps/ios/AGENTS.md](apps/ios/AGENTS.md)；Plugin 路由白名单、七类受限写入、自升级与 `/compact` 见 [docs/design/plugin/functional-design.md](docs/design/plugin/functional-design.md)；身份迁移与锁见 [docs/plugin-integration.md](docs/plugin-integration.md)；其余专题见 [docs/README.md](docs/README.md)。
