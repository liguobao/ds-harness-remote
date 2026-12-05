# Repository Guide for Agents

全局硬约束与按需索引。目录、构建与校验命令见 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)，专题见 [docs/README.md](docs/README.md)；清单、跟踪产物、locale 同步与静态隔离/白名单由 CI 门禁执行。

## 范围与构建陷阱

- 不硬编码版本或构建号，以各包 manifest 与 lockfile 为准；禁实现多账号 Server、Remote Web 会话 UI 与 Admin，[docs/server.md](docs/server.md) 仅作完整站点设计。
- `pnpm --filter` 对 `packages/plugin`、`packages/tui`、`packages/tui-plugin` 须用路径（与根包或彼此重名）。
- Fresh clone 或改共享包后先跑 `pnpm --filter './packages/**' -r build`；全仓生产构建必加 `--workspace-concurrency=1`；改插件或共享包后同步重编并提交 `packages/plugin/dist/{index,client.github}.js`。
- npm 发布仅在 `packages/plugin` 执行，禁根目录 `npm publish`；外部原生 WebRTC 探测必带 `ELECTRON_RUN_AS_NODE=1` 并拒 Electron。

## 安全、加密、身份与权限不变量

- **加密与零明文**：线协议以 [docs/protocol.md](docs/protocol.md)、`packages/protocol` 与 `fixtures/` 为准，变更同步 schema、`fixtures/` 与消费端。业务仅经 `Noise_IK_25519_ChaChaPoly_SHA256` 传输；明文、未知 `connection`、错 target、重放与 identity 不匹配均 fail-closed，Server membership 与 Host 本地 trusted peer 须同时成立。
- **Server 盲转发**：`apps/server` 零解密盲转发，refresh 丢响应恢复不落明文 bearer、拒祖先且不撤现凭据。
- **禁重放与脱敏**：`AdaptiveTransport` 仅重试精确 `4001 / CONNECTION_FAILED` 并重握 Noise；Client GET 遇 `401` 至多刷新一次，严禁重放 mutation、Prompt、审批或终端输入；`/compact` 遇 `unconfirmed` 与 `remote_download_file` 遇 `unknown` 禁重提。Token、私钥、配对码、二维码、Prompt、源码、隐私路径与工具/终端输出禁写日志。
- **身份隔离与锁**：凭据按 Server origin 与 Host/Client 角色隔离，迁移禁静默覆盖或另建身份；V2 硬链接刷新锁不按时间抢锁（升/降级前停全部 Harness）；`4003` 停抢占；DSH-Go 配对限 Host `inbound-only` 禁建 Client。
- **监听与自身保护**：Plugin 禁公网监听，仅受限 loopback / RFC1918 / 同链路 IPv6 临时监听，凭一次性票据并随父连接回收；出站预览禁公网、CONNECT 与通用 TCP 转发。Host 控制路由限 loopback `/ds-harness-remote`；远程通道严禁修改、停用、卸载或更新 Remote 自身及所属 bundle，启动禁误禁他人 `dsh-remote`。
- **数据面与受限写入**：Harness 仅用官方 `TypertGateway`（禁重开 ApiProxy），`harness.transport.describe` 仅认 `gateway/arguments-invalid`；审批限单次允许/拒绝（禁 `allow_session` / `allow-always`）。禁通用 fs 写与远程桌面 RPC（仅登记的七类受限写入）。CodeX/ACP 保持独立数据面与纯内存投影，禁写 DSH `SessionStore`/Workspace/Harness 日志，禁猜 adapter 或降级；共享终端受 `terminal.enabled` 控制并绑设备归属与单连接输入权。

## Test Policy

- 预算聚焦协议、加密/身份/重放、鉴权/锁/迁移、fail-closed/allowlist/异步压缩与传输状态机；禁纯展示 UI、文案或源码字符串匹配单测，禁 `skip`/`exclude`，多变体用 `scripts/test-scenarios.mjs` 矩阵；Node 单测不替代移动端原生验证。

## 修改前必读文档

修改下列领域前，必须先阅读对应规范文档：

- **线协议 / Schema / `fixtures/`**：[docs/protocol.md](docs/protocol.md)
- **传输 / 网络 / 加密 / DSH Web LAN**：[docs/network.md](docs/network.md)、[docs/end-to-end-encryption.md](docs/end-to-end-encryption.md)、[docs/design/dsh-web-lan.md](docs/design/dsh-web-lan.md)
- **Host 插件 / 路由白名单 / 受限写入 / 自升级 / `/compact` / 终端**：[docs/design/plugin/functional-design.md](docs/design/plugin/functional-design.md)
- **凭据 / 迁移 / V2 刷新锁 / 设备配对**：[docs/plugin-integration.md](docs/plugin-integration.md)、[docs/device-pairing-v1.md](docs/device-pairing-v1.md)
- **ACP / CodeX 后端**：[docs/acp-remote.md](docs/acp-remote.md)、[docs/codex-remote.md](docs/codex-remote.md)
- **移动端（Android / iOS / HarmonyOS）**：[packages/app-core/AGENTS.md](packages/app-core/AGENTS.md)、[apps/android/AGENTS.md](apps/android/AGENTS.md)、[apps/ios/AGENTS.md](apps/ios/AGENTS.md)、[docs/harmony-client.md](docs/harmony-client.md)
- **文档卫生与其余专题**：临时验收、地址、日志、构建哈希与调试截图禁入库或堆入文档；`docs/TODO.md` 保留未修的 Metro `@noble/hashes/crypto.js` fallback 待办；其余专题（自部署 Server、安装脚本、兼容基线）见 [docs/README.md](docs/README.md)。
