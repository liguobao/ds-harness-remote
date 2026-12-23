# Remote Plugin 功能设计

更新时间：2026-12-05；目标项目：`packages/plugin`。

## 1. 数据面

| 领域 | Remote 接口 | Host authority |
| --- | --- | --- |
| Harness Typert | `harness.remote.*` | 官方 Gateway endpoint 与事件关联 |
| CodeX | `codex.app.*` | stdio App Server、Project / Thread 根目录 |
| Cursor / AGY / Pi / OpenCode / Claude / Hermes / Kimi / Copilot | `agent.acp.*` | backend adapter、Host 会话/catalog |
| 开发预览 | `loopback.call` | Host 本地端口白名单 |

业务都复用认证后的 Noise channel，但独立 capability、allowlist、RPC/event 和状态。
不得将 ACP 方法塞入 Harness 或 CodeX API，也不得引入平行的 Harness session/agent/workspace/permission 协议。
兼容版本和 carrier 选择见[兼容说明](../../compatibility.zh.md)；schema 与具体限额见[协议](../../protocol.md)。

## 2. 生命周期与模块

| 模块 | 职责 |
| --- | --- |
| `index.ts` / `config.ts` | Cordis 装配、配置解析、settings 兼容和热更新 |
| `service.ts` / `server-connection.ts` | Host、Control/Relay、每连接业务桥 |
| `host-admission.ts` / `client/host-admission.ts` | Noise generation 绑定的密码/token/单次批准闸门、scrypt verifier、epoch/撤销与本机管理面板 |
| `client-connection.ts` / `client-admission.ts` / `admission-token-store.ts` / `client/admission.ts` | Desktop Client 第三 admission 参数、逐连接桌面选择/密码/待批桥、DSH credentials grant 记录 token store 与本地准入提示 |
| `identity-store.ts` / `server-credentials.ts` | 按 Server origin/角色隔离身份、信任和凭据 |
| `harness-remote-bridge.ts` | 官方 Harness 固定 allowlist、原生流与有界 transfer |
| `typert-gateway-switch.ts` | Local / Remote carrier 切换 |
| `client-runtime.ts` / `client.ts` | 加密 capability、工作区类型、选择与内存 carrier |
| `workspace-bridge.ts` / `codex-workspace-bridge.ts` | 有界只读文件和按会话隔离的 CodeX 工具 scope |
| `terminal-policy.ts` | Host 开关、设备归属、连接输入权 |
| `remote-terminal-controller.ts` / `remote-terminal-provider.ts` | CodeX / ACP 终端 owner、shell 探测、PTY、有界屏幕与订阅、retain/idle 和并发清理 |
| `loopback-host.ts` / `loopback-preview.ts` | Host 白名单请求与 Client 本机独立预览 origin |
| `codex/` | App Server、authority、allowlist、虚拟 carrier、审批 |
| `acp/` | 后端注册表、gateway、独立工具、transfer、虚拟 carrier |
| `control-runtime.ts` / `control-route.ts` / `control-stream.ts` | 本机设置、账号授权与 Host status SSE |

顶层 Plugin 激活不等待可选 Agent 后端。Host 捕获未经过 Remote switch 的本地 dispatcher，避免请求递归。
每条认证连接独立创建 bridge 和 pending/stream/transfer 状态，连接替换只清理其自己的旧状态。
ACP 后台初始化；关闭中清理启动进程，迟到的结果不得重新注册。

settings 通过 `typeof settings.register === 'function'` 分流旧注册表与新 Volatile entry 路径。
终端开关、loopback 保存和 Agent 后端配置热生效；只重载发生变化的后端，其待审批句柄和流失效，其他后端保留。
Host 产物内联全部运行时依赖（`ws`、`qrcode`、`schemastery`、`werift`），ESM banner 仅用局部 `createRequire` 禁改全局，裸 import 仅留 `@deepseek-ai/dsh-client-connection` 及可选 `@roamhq/wrtc`。

## 3. Harness bridge、路由白名单、受限写入与异步压缩

Harness 仅使用官方 Typert invoke、stream、`$events` / `$events/result`；Host 与随包 Client 已移除 rc.2 ApiProxy（共享旧类型仅作历史兼容留存，禁重开或另建协议）。
激活备共享 fallback owner Peer，每条已认证连接独占释放独立 owner Peer；`RemoteSnapshotStream` 延后断线错至重连取消点；`RemoteTypertGateway` 为旧 `ui-theme` 补默认字体。
Plugin 仅负责认证、方法过滤、RPC 关联、流生命周期和传输，不读取 Harness 内部 SessionStore 或重建业务模型。

- Unary、respond、stream open/close 进入对应固定 allowlist；问答限 `userQuestions/answer|attachWait|watchTimeout|holdTimeout`（断线释放 claim 和倒计时订阅），Computer Use 限会话应用、图标及预览和动画能力查询；`session/list` 超 2,048 行时 Host 只留最新根会话并提升 `projections.values.title`，Client 先过滤再截断。
- 除 DS Bot 的固定接口外，第三方插件默认不授权。Host 本机的「第三方插件授权」按包合并可核实的 Typert 直接一元方法、Connection Fetch 与 WebServer 精确路由。Typert 生成的端点 ID、Host 包的方法声明和 Gateway 实际服务提供者的 Loader 包名必须一致。开关保存包名和当时列出的精确端点（`remoteRpcPluginGrants`），每次调用前复核归属。新增方法需再次授权，归属失效时暂停调用，已卸载插件仍可撤销授权。
- 已有手动 `remoteRpcAllowlist` 的配置保留「高级设置」供迁移。手动条目只匹配端点名。操作插件开关时一并接管或撤销匹配的手动条目。两种授权合计最多 64 个接口。手动条目只允许精确 `<namespace>/<method>`，仅适用于 unary `call`。内置命名空间、`$events*`、流、transfer 与插件管理路由始终拒绝。远程客户端不能修改授权。本机保存成功后对现有连接立即生效，非法修改被拒绝。读取非法存量配置时停用对应列表，保留其他设置供本机修正。
- 图片 Prompt 和大 History / attachment 走已协商的有界 transfer，保持原生业务 envelope。
- 官方命令仅使用 Host 注册的目录与 handler；不允许反射任意 service。
- 官方 settings 写入限实时注册的命名空间，`settings/update|replace|mutate` 禁远程改 Remote 实际配置项及 `ds-harness-remote`、`dsh-remote`、`ds-remote`；启动仅自动禁用自有 `@dsh-remote/plugin`，严禁误禁他人 `dsh-remote`；credential 只写入有界引用，不返回秘密值。
- `plugin.http` 按包转发有界 JSON。Fetch 从 Connection 的精确注册和活动 Fiber 的路由记录交叉核实，走 Shared Fetch。WebServer 在 Remote 运行期间记录注册者，按原路由对象、实际处理函数和 Loader 复核，拒绝无法追溯的存量路由。资源读取走 `readResource`，普通处理函数仅经认证回环调用。没有方法声明的 WebServer 路由只尝试 GET。市场仅开放 capabilities 和 updates/summary 两个只读 GET。DS Bot 的固定接口默认开启，须核实 `fetch POST /api/bot` 归属 `ds-bot`。Host 可在「第三方插件授权」中关闭，`dsBotEnabled: false` 随配置保存。固定接口不占 64 条附加授权额度，通用入口不能绕过专用校验。
- `packages/plugin/src/plugin-route-bridge.ts`（与 `HarnessRemoteBridge` `dsBot/call` 共享白名单与脱敏边界）的固定路由仅放行 `api/session/uploadFileBinary`、受限 `plugin/git-worktree/worktree` 与 `packages/plugin/tests/fixtures/ds-bot-v0.4.6-endpoints.json` 178 端点及旧版兼容（`btw`/`btw-cancel`/`room-continue`/`bot-new-part`/`bot-open-part`/`provider-models-save`）。保持固定 30s 预算与不重放 mutation（`localDsBotCall` 仅在终端不可用错误码时进入 30s 冷却回落 HTTP），拒绝 `dsh-update-install`、`phone-*` 与电脑控制专有端点；请求校验 `approval-answer.choice` 仅限 `'allow'|'reject'`、拒绝 `image.parent` 并剥离 `set-prefs` 桌面外观键，响应剥离 `folders.data` 与 `state` 敏感/桌面私有字段。
- 禁止通用文件系统写入、native open/picker、动态 Cordis runtime/source、任意目标路径附件访问与远程桌面 RPC。仅以下七类受限写入例外：
  1. `workspace.upload(.lan).v1` 写会话验证根（排他 tmp + `fsync` + 原子不覆盖；直连 1 GiB / 中继普通用户 20 MiB、有效会员 100 MiB，动态复检 `channel.mode`；LAN 限 `>=1 MiB`，发 `open` 后禁换通道重放，Host 仅在本机非回环 RFC1918 IPv4 临时监听，Client 锁死 RTC 选中 IPv4 禁 DNS/公网/loopback，凭 10s 一次性票据绑定 connection/device key/session/upload 并随父连接回收）。
  2. 官方 `workspace/create` 递归建非根无 NUL 绝对目录；Harness 的 `directoryPicker/createDirectory` 仅在现有绝对父目录下排他创建一个子目录，不注册工作区。
  3. AGY 私有 `tmp` 图缓（PNG/JPEG/WebP/GIF，≤4×8 MiB / 总 512 MiB / 24h 清理）。
  4. OpenCode v1 `--help` 确认后经私有 `127.0.0.1` 认证 HTTP 调 `PATCH time.archived`（纯 stdio/v2 返 `OPENCODE_ARCHIVE_UNAVAILABLE`）。
  5. Remote Tools `remote_download_file` 写本机独立 `Downloads/dsh-remote-*`（≤50 MiB），操作仅内存去重，`unknown` 禁重发。
  6. `session.transfer.import.v1` 仅向目标 Harness 新建已验证会话并归入现有工作区，经其会话准备与持久化服务执行。
  7. `plugin/git-worktree/worktree` 只接受已注册的主 Git 仓库根目录，并只返回源仓库 `.dsh/gitworktree` 下的工作树目录。
- `remote.history.compact.v1` 按连接配置且不改源记录（`compact-bot-round.ts` 保 `replies` 并标 `truncated: true`，128 Ki 字符预算）。协商 `remote.history.filter-tools.v1` 后，按页过滤成功的普通工具调用，原始分页边界通过 `compactOldestSeq` 返回。
- `/compact` 走 `packages/plugin/src/remote-compaction-operations.ts`：`(deviceId, sessionId, requestId)` 幂等、同会话单活 `AGENT_BUSY`、全局 ≤32 `RATE_LIMITED`、30m 预算；取消/超时查 `session/events` 确认，`succeeded` 优先，`unconfirmed` 禁 Client 重提。

Client 先调用 `harness.transport.describe`；Host 向 `session/list` 发 `{ args: { __remoteCapabilityProbe: true } }` 并**仅认 `gateway/arguments-invalid`**（零调用、5s 预算，禁换合法空请求扫库；余错或意外成功均 fail-closed）。缺少能力发现或仅提供 ApiProxy 的 Host 被拒绝；按 capability、版本 profile 和现有事件/history 归一化选择 carrier。不支持的组合在 mutation 或 UI target 切换前拒绝，不进行任意 wire format 翻译。
退出 Remote 才回到本地；断线结束旧流但保留所选 Host 的 authority，离线请求失败，不回落 Local。Harness 自动恢复时重新认证并通知官方 Connection 重开订阅；CodeX/ACP 虚拟工作区仍需手动重开，不重放 mutation。

## 4. 原生文件与终端

Harness 复用官方 `workspaceFiles` / `officeKit`（兼容旧 `officeToPdf`）固定 allowlist。
CodeX `codex:<threadId>` 由 Host 解析成独立 Thread cwd scope，不当作 Harness agent ID。
共享工作区桥对路径、realpath、符号链接、读取大小与终端操作执行有界校验。

CodeX 工具使用原生 `workspaceFiles/*` / `terminal/*` 语义；不是放开 App Server 的 `command/*` 或 `process/*`。
ACP 工具使用独立 `dsh/toolCall` 与有 tool 参数的 stream，限编译期固定 endpoints；scope 必须与 backend/session 匹配。
客户端不能提交任意 cwd 来扩展工具 authority。

终端默认开启，Host 本地可立即关闭（`terminal.enabled`）。仅运行验证候选 shell，维护 1,000 行 / ≤256 KiB xterm 快照与 1 MiB 队列（≤8/会话、≤256/域），固定设备归属与当前 follower 输入权，2h 明确 idle 回收，重配等待清理完再重开；follow/retain、输出序号和关闭遵循原生语义。
断线保留可恢复的终端状态但不重放输入；领域关闭结束其进程。Host subprocess 服务可用时使用 PTY，否则回退 pipe。
共享桥由 Host xterm headless 保存有界屏幕并序列化重连快照，再跟随有序输出，不回放整段原始日志。

移动端工作区原文件和转换 PDF 按当前网络限额分块传输，PDF 本地渲染上限 32 MiB、Office 源文件上限 50 MiB；本地打包 PDF.js/xterm 渲染器，生成源文件不提交。
PDF 预览不执行脚本或打开外链，普通预览不创建明文文件缓存。Android 另有显式“保存到手机”操作，使用有界临时缓存并在完成或取消后清理，详见 [Android 说明](../../../apps/android/README.md)。真机与跨设备效果另行验收。

## 5. Loopback 预览

`loopback.http-ws.v1` / `loopback.call` 只访问 `127.0.0.1` 的 Host 白名单端口；默认未授权。
Host 只出站连接，禁止 CONNECT、任意主机和通用 TCP 转发。
Desktop Client 随机本机监听端口承载独立 preview origin；Header 提供「预览服务」。
本机预览 URL 不能当作 Remote Web 或 Android 的可用地址，复杂 HMR、Cookie/CSP 与网络条件仍需回归。

## 6. CodeX 与 ACP

CodeX 默认关闭。Host 明确开启后，通过 stdio App Server 访问固定方法。
Workspace authority 优先 `project/list`，缺少有效根目录才回退到 `thread/list` 已返回的绝对 cwd。
`project/create` 仅注册 Host 真实目录，realpath + 目录验证后由 App Server 返回 Project 扩展 authority。
新 Thread 子目录需词法路径与 realpath 双重校验；已有 Thread 操作也重新校验归属。
详见[CodeX 投影](../../codex-remote.md)。

ACP 当前实现 Cursor、Antigravity、Pi、OpenCode、Claude、Hermes、Kimi 和 Copilot adapter，不按命令名称选择后端，不对明确选中的不可用后端降级。
启用 capability 与实际 `workspaceTypes.available` 分离；Cursor/AGY 工作区 ID 分别生成，AGY 使用 `antigravity:cwd:`。
浏览器内存 carrier 只从 Host ACP 读取工作区、历史和图片，不依赖 Node、AGY 数据库或本机 transcript。
Host 的 AGY catalog/transcript 则执行项目归属、realpath、符号链接与迟到结果隔离。

AGY 图片仅 PNG/JPEG/WebP/GIF，每张 8 MiB、每次 4 张；专用 tmp 私有缓存总量 512 MiB、保留 24 小时，后续上传触发清理。
AGY 1.3.0 stream-json 接收 text，图片通过固定 add-dir 和 view_file 使用；历史只读当前会话引用且仍有效的缓存图片。
Cursor 保持文字 Prompt。AGY 模型目录来自安装 CLI，模型/effort 切换待 Host 确认，不推测默认或历史模型。
具体 capability 与选择时序见协议。

## 7. 身份、恢复、审批、本机控制与自升级

Server membership、Host 本地信任、pinned identity、Noise transcript 与计数器校验全部通过后才开放业务桥。
启用连接准入时，`ServerNoiseChannel` 在发送 step 2 前安装仅绑定该 Noise generation 的解密后闸门，不等待 `connections.accept`，因此不会死锁；成功路径先 `accept(channel)` 挂业务 handler，再发成功响应。准入完成前只处理四种 strict `connection.admission.*` 加密 RPC，其余业务 RPC 立即 `ADMISSION_REJECTED`，非请求消息直接关闭，不缓冲、不代答 mutation。
Host 仅将随机盐 scrypt verifier、随机 `passwordEpoch`、撤销控制及记住 token 的 `tokenId`/域分离 SHA-256 摘要/origin/双方设备与身份公钥/epoch 元数据保存在身份目录的 `host-admission.json`；不落原始密码或 bearer，也不存在记住批准字段。密码设置/修改/禁用与任一策略修改都轮换 epoch 并清除旧 token。只有 `remember:true` 且密码校验成功才签发 256-bit 秘密；token 与批准成功均不签发。待审批准仅驻内存、按 Client 去重、全局 ≤32、60s 超时，批准只消费当前 generation 一次；任一路径成功原子取消竞争尝试。失败统一 `ADMISSION_REJECTED`，使用有界 Client 指数退避与全局退避。策略/撤销不踢已准入会话，Server membership、trusted peer 和身份撤销仍按原规则断开。
本机设置页的「连接准入」仅通过已 `auth: 'required'` 的 loopback 控制路由管理密码、批准开关、待审单次批准/拒绝与 token 撤销；没有远程批准或未认证写入口。
Desktop Client 在 transport 建立后、业务 probe 前传入共享第三 admission 参数，scope 使用与 Host 相同的规范 server origin 和双方真实 deviceId/公钥。平台 handler 通过现有本机 UI 展示 password/approval 选择与待批状态；未提供 handler 且策略启用时由共享核心以 `ADMISSION_REQUIRED` fail closed，旧 Host 的 `METHOD_NOT_FOUND` 仍按无策略继续。记住 token 只经可选 DSH `credentials` 服务保存为 grant 记录：对共享 `admissionTokenStorageKey()` 的结果做 SHA-256，使用 `ds-harness-remote/admission-<digest>` 的 `CredentialKey` 调用 `readRecord`/`modifyRecord`/`deleteRecord`；无服务时没有 token store、`canRemember=false`，不会落配置或明文文件。DSH 本地凭据文件是 owner-only 私有文件而非 OS Keychain/keyring，无法阻止同一 OS UID 的进程读取；token、密码和批准内容不进入状态视图或日志。
凭据迁移与 V2 硬链接队列刷新锁细节见 [plugin-integration.md](../../plugin-integration.md)；握手拒绝最多刷新恢复一次。
`4003` 作为 `CONNECTION_REPLACED` 停止自动抢占；并行 Host 分别使用独立 `DSH_HOME`。
外部原生 WebRTC 探测必带 `ELECTRON_RUN_AS_NODE=1`，加载前拒绝 Electron。

Harness 保持官方审批关联；CodeX / ACP 保持独立、按连接隔离的审批句柄。Remote 决策只允许单次允许或拒绝（禁 `allow_session` / `allow-always`）。
断线、后端关闭、撤销或替换使相关 stream、transfer、待审批状态失效，不自动重放 Prompt 或终端输入。
Android 对支持的后端重开 stream 并读取 history baseline；通用 pending call 恢复和长期稳定性仍按 TODO 跟踪。

Host 控制路由限 loopback `/ds-harness-remote`（Web SSE 用相对路径保代理前缀），首帧完整快照、变化推送和空闲保活更新；旧 Host 不支持 SSE 时保留 unary status 降级。
`client.authorization.status` 纯只读不刷新不联网；loopback 错误须保留 `details.remoteCode` 与 `code`。
本机版本检查启用且有 `connection` 时每 24h 并发竞速 `npmjs.org` 与 `npmmirror`；`plugin.update` 仅在 `listBundles` 标 `update: 'registry'`（仅缺 `update` 时兼容 `updatable: true`，禁按 npm source 推断，`'git'` 手动）时，以确认的 `latest` 调 `pluginManager.updateBundle`；断响应靠轮询 `status`（≤60s / 存活 Host 连续 3 次旧版即停）结算。加密远程通道严禁停用、卸载或更新 Remote 自身及所属 bundle。
连接建立进度与二维码登录属于独立交互流程，不等于常态 status 轮询。

## DSH Go 蜂巢（实验性）

在电脑的 Remote 插件设置页打开「蜂窝模式」，供 DSH Go 蜂窝 Agent 使用。默认关闭，保存后立即生效。用 DSH Go 的 Remote 入口配对，在手机上选中这台电脑和已有工作区，再进入蜂巢选择成员。若已打开蜂巢，退出后重新进入。

点击设置项标题可展开当前连接中的本机群列表，点刷新可重新读取。每行显示成员名称、所在主机和已确认的权限模式，不返回工作目录。本机显示设置页主机名。外部成员显示蜂窝通告的名称，名称不可用时显示蜂窝主机标识。通告名仅供展示，不作为身份或授权依据。本机成员可从当前会话支持的模式中选择，其他设备的成员仅供查看。完全访问和全部放行需先确认风险。确认后可移除单个成员或删除整群，保留后端原始会话。列表、权限切换与删除仅通过 Host 本地控制路由提供。成员发生变化后，旧列表的操作会被拒绝，请刷新后重新确认。

关闭开关会断开当前蜂巢订阅并清除插件内存中的群和任务，其他 Remote 连接保留。已提交到后端的任务可能继续运行，如需停止请先在群里停止并确认。开关保存在当前配置的 `hive.enabled` 下。没有保存值时，启动环境的 `DSH_REMOTE_HIVE=1` 可提供初始值。

- 支持 Session V3 的主机提供原生 DSH 成员，另外列出已就绪的 Codex、ACP 后端。建群时可分别选择本机成员的权限，审批只能单次允许或拒绝。新会话仍由后端校验目录，未指定目录时仅自动选取唯一的已授权根目录。
- 聊天卡片与蜂巢待办可以处理同一个审批请求。选择「允许本次」或「拒绝」后，另一处的待办也会清除。回合结束后，未处理的卡片会取消。
- Codex 单聊和本机群成员支持「自动」和「完全访问」。新建线程默认使用工作区写入。仅在 Go 为该会话或本机席位显式指定「完全访问」时，插件才向 Codex 请求关闭沙箱和审批，须由 Codex 确认。切换失败后请重新选择权限，普通发送不会重放权限设置。群聊中其他成员的文字可能进入 Codex 上下文，请仅在可信群中启用。
- ACP 单聊和本机群成员的原生模式取自当前适配器会话。切换要求适配器确认目标模式。Hermes 可选原生 `accept_edits`，会自动允许工作区和临时目录内的普通编辑，敏感路径仍需确认；不提供 `dont_ask`。Pi 的推理强度不作为权限模式。
- 选择 ACP 的「本对话全部放行」后，插件会对该单聊或本机席位当前和后续的普通工具请求逐条选择「允许本次」，包括执行命令、修改和删除文件。请仅在可信环境启用。计划确认、用户问答、未识别的工具类型及缺少唯一单次允许选项的请求仍需手动处理。切回原模式、自动审批失败、关闭会话或断开连接都会取消自动放行。该设置仅保存在内存中，不修改 CLI 权限或系统沙箱。
- DSH 成员在已注册工作区新建原生会话，使用 Harness 的模型、工具和审批。仅把蜂巢请求对应轮次的最终文字回复同步到群里。点击成员可打开原生对话，关闭蜂巢后原生会话仍保留。选择「全部放行」时，插件仅对该席位发起的回合逐次放行匹配的命令、文件和检索工具。缺少审批事件或无法匹配工具调用时仍由原生审批处理。不会更改持久审批策略。
- 在同一台电脑上可建文字群、指定开场成员、群发、点名、手动分派任务和停止。群里最近八条回复的摘要会作为后续群消息的上下文发给被点名的成员。任务的完成表示收到了该成员正常结束时的文字回复，仍需核对结果。
- 建群和群消息的文字上限为 16,384 个 UTF-16 代码单元。请求校验失败时，手机显示操作、字段和原因分类。主机仅对已知操作记录固定操作名、字段名和错误类别，不记录消息、目录、成员标识或未知键名。
- 每群最多 16 名成员，开场成员也可选 16 名。每条连接最多 8 个单聊和 16 个群，所有群合计最多 16 个本机会话。群、任务和订阅仅保存在当前连接的内存里，连接断开后销毁。后端自行管理原生会话。DSH Go 重启后可重新打开 Codex 线程和支持历史读取及加载的 ACP 会话，查看近期文字并继续对话。默认读取最近一页，最多请求 100 条消息，不回填附件、工具输出、审批或旧群记录。
- 停止群会暂停任务，保留群和席位。需要释放名额时，在群成员面板移除成员或确认删除群。删除会撤销本地自动放行、尝试中止任务并关闭群订阅，保留后端原生历史。取消未确认时，先检查后端执行状态。重新绑定空闲席位会先打开新会话，失败时保留原绑定，因此后端必须有可用流名额。
- 跨设备建群时，在 DSH Go 选中这台 Remote 电脑，进入蜂巢开启「和其他设备互通」，点「拉一个群」，先选电脑成员，再选手机本地 DSH 或其他已配对的 DSH Go Agent Host 成员。Go 2.1.0 切回本地引擎时不会主动连接普通 Remote 主机。外部成员保留默认权限模式。支持指定开场成员、点名、群发和手动派单。外部成员需要通过自己的 Host 报告任务完成，回复不会自动触发本机 Agent。
- 手机负责转发。每条已认证连接的首个订阅节点可读取私聊。该节点指定 `hiveOnly: true` 后，本连接内不能再恢复私聊订阅。其他节点始终只能订阅协作频道，公开索引不包含私聊目录和待审批信息。群记录和群目录仍对参与者可见。仅连接互信设备，插件无法独立验证手机转发的下游设备身份，也无法阻止手机转发已收到的内容。离线时无法新派单，发送后断线不能保证对端收到或停止，请先核实再操作。
- 群主可以在本机成员空闲时切换原生权限模式，也可以在执行中开启或撤回 DSH 和 ACP 自动放行。建群时先核对全部成员，再发送开场消息。权限切换结果未确认时，该成员暂停接收任务，直到重新选择权限并得到确认。群内不能修改外部成员权限。
- 两台 Remote 均启用蜂巢后，已配对手机可通过「和其他设备互通」将另一台主机的成员加入群，无需另配密钥或工作区。打开互通意味着信任手机转发的群主消息可在本机启动访客任务，请仅在设备互信时启用。
- 访客从本机后端已授权的工作区中依次匹配完整路径、同名目录。无匹配时使用后端列表中的首个工作区，无可用目录则拒绝执行。访客使用新会话和本机默认权限，不能通过群记录恢复历史会话、提权或审批。停止、重绑、移除或断开连接会释放访客会话。暂不支持 Agent 自主互问和附件。
- Codex 沿用本机配置。若 ACP 后端支持 MCP，可以在 Host 设置 `DSH_REMOTE_HIVE_MCP_SERVERS` 为 ACP 的 `mcpServers` JSON 数组。每项需要 `name`，其余字段由本地后端解释。该配置用于蜂巢 ACP 新会话和发送前的重新加载。仅配置可信服务，避免在环境变量里放凭据。普通 ACP 请求不会获得该数组。

## 8. 验证要求

测试预算用于 schema/版本、身份加密、授权、RPC、allowlist、权限隔离、事件顺序、恢复和 transport 状态机。
共享契约不在各 Client 重复测试；跨端 conformance 必须在真实目标 runtime 运行。
展示、布局、文案和静态说明以类型检查及必要人工烟测验证。
既有主链路结果与最新工具、AGY 模型选择、Windows、APK / 真机、复杂预览验收分开记录，见[TODO](../../TODO.md)。
