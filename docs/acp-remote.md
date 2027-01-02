# ACP 后端接入与实现

Cursor、Antigravity、Pi、OpenCode、Claude、Hermes、Kimi、Copilot 使用独立 `agent.acp.*` 数据面；Codex 使用 [App Server 领域](codex-remote.md)。本篇统一维护后端安装、运行差异与 adapter 接入。RPC/schema/限额统一在[协议](protocol.md#agent-acp-domain)，不在多份指南重复定义。

## 启用已有后端

1. 在 Host 安装对应 CLI，完成其本机授权，并确认命令能运行：Cursor 使用 `agent`，AGY 使用 `agy`，Codex 使用 `codex`。
2. 打开 Host 的 **Remote 设置 → Agent 后端**，检测对应命令；需要时设置绝对命令路径。
3. 开启所需后端并保存。配置热生效，仅更新变化的后端，无需重启整个 DSH；CLI 可发现不代表已登录或协议就绪。
4. 在 Client 登录同账号，选择在线 Host，再选择已就绪的后端工作区。Desktop 与 Android 使用现有工作区/会话界面。

CodeX 和全部 ACP 后端默认关闭。Host 必须明确开启所需后端。未就绪的后端不能自动替换为其他后端。
工作目录须在 Host 上已存在；Codex 新增 Project 仅注册真实目录，不创建目录或写入 Harness 存储。

打开已有 ACP 工作区或刷新会话列表时，Client 不会自动新建会话。即使没有历史会话，也可以打开
Host 已登记的用户主目录并手动新建首个会话。Host 按后端核对登记记录或原生会话目录，已删除的
工作区不再生效。此规则不允许远程新增主目录工作区，也不改变系统目录和存储目录的限制。

| 后端 | Host 接入 | 使用范围 |
| --- | --- | --- |
| Cursor | `agent acp` stdio，每个会话独立进程 | 文字 Prompt、流式回复、中断、单次审批、真实模型选择 |
| Claude | `claude-agent-acp` stdio | 工作区/历史、文字、流式工具、中断、单次审批、模型/effort |
| OpenCode | `opencode acp` stdio | 工作区/历史、文字、按能力发送图片、流式回复、中断、模型/effort |
| AGY | 优先原生 `agy acp` stdio（回退 `agy --input-format stream-json --output-format stream-json`） | 工作区/历史、文字与受限图片、流式回复、模式/模型/Thinking 选择 |
| Pi Agent | `pi-acp` stdio（内部启动 `pi --mode rpc`） | 工作区/历史、文字、流式工具、中断、模型/Thinking |
| Hermes | `hermes acp` stdio（Hermes Agent 自带 ACP 服务端） | 工作区/历史、文字与多模态图片、流式思考与工具、中断、单次审批、模型选择 |
| Kimi | `kimi acp` stdio（Kimi Code CLI 自带 ACP 服务端） | 工作区/历史、文字与多模态图片、流式思考与工具、中断、单次审批、模型/Thinking/模式选择 |
| Copilot | `copilot --acp` stdio（GitHub Copilot CLI 自带 ACP 服务端） | 工作区/历史、文字、流式思考与工具、中断、单次审批、模型/推理强度/模式（禁用 Autopilot） |
| Codex | `codex app-server` stdio | Project/Thread、历史、文字/图片、模型/权限、中断与审批 |

图片规格对 AGY、Hermes 与 Kimi 相同：每张最多 8 MiB、每条消息最多 4 张（合计不超过 32 MiB），支持 PNG / JPEG / WebP / GIF，单边不超过 8192 像素且不超过 4000 万像素。AGY 将图片写入 Host 专用私有 tmp 缓存，保留 24 小时，系统提前清理 tmp 后图片可能不可用；Hermes 与 Kimi 以 base64 内联透传，不写 tmp 缓存。
工具可用性以 Host capability 和会话 scope 为准。最新工具、AGY 加密跨设备链路、Windows、APK/真机与长期稳定性仍有待验证项，见 [TODO](TODO.md)。

Desktop 选择、拖拽或通过 `@绝对路径` 引用本机普通文件时，Remote 通过独立的 `workspace.upload.v1` 上传到 Host 验证的会话根目录。ACP 收到文件的相对路径文本。Host 不支持上传或上传失败时，不发送该消息。图片仍遵循各后端已有的图片能力限制。

## 后端说明

### Cursor

Cursor adapter 默认**关闭**。开启前请在 Host 本机完成 `agent login`，或配置
`CURSOR_API_KEY`。也可在 Desktop 插件设置中切换开关（立即生效）。

工作区合并 ACP 会话目录与 Cursor 桌面端 `User/workspaceStorage` 中的本地目录元数据，
因此仅在编辑器打开过、尚无 CLI 会话的目录也可发现。多根工作区支持标准 JSON
`.code-workspace` 的本地 `folders`（含相对路径）；带注释的配置不会被自动发现，
需用 Remote 目录选择器逐个添加 `folders` 引用的目录，或先改成标准 JSON。
发现结果仍需通过 Host 的现有目录与工作区权限检查，已移除目录不会重新出现；
远程 URI、失效目录与符号链接元数据不会导入。桌面端私有聊天数据库不读取，
已有会话与历史仍由 `agent acp` 提供。认证失败或会话目录读取失败会显式报错，不再显示为空工作区。

```yaml
ds-harness-remote:
  cursor:
    enabled: true
    binary: agent   # 或 ~/.local/bin/agent 的绝对路径
```

### Antigravity（AGY）

Android 的 `antigravity` 工作区独立使用 AGY catalog/history/prompt 与 ACP stream。首次连接
和刷新均发现 Host 既有目录与会话；新建会话保持空白，回复后更新标题，重连重新加载历史并
订阅 stream。图片通过私有 tmp 缓存与有界 ACP transfer；不调用 Harness Prompt 或写入
SessionStore。批量读取列表不触发预热，选中目录才预热。原生 `agy acp` 历史回放采用 120s
`session/load` 预算与流式轮次折叠（软窗口 8 MiB / 10,000 折叠事件，多模态单轮硬上限 48 MiB / 20,000 折叠事件），
多轮长会话保留尾部轮次再交由网关分页切片；旧版 stream-json AGY 的 `dsh/sessionHistory` 分页直接下推
至 `transcript.jsonl` 尾部反向分块扫描与图片按页懒加载（仅单行超 64 MiB 或单页超传输上限时 fail-closed 报错）。部署与目标平台限制统一见 [TODO](TODO.md)。

原生 `agy acp` 1.6.0 适配要点：
- **延迟鉴权确认**：`initialize` 不会校验登录态，故启用 `deferAuthConfirmation: true`，仅在真实会话调用成功或返回鉴权错误后更新 `authStatus`。
- **免重放会话恢复**：后端声明 `sessionCapabilities.resume` 时，主交互进程将非历史附着请求内部优化为 `session/resume`；独立历史 reader 仍始终调用 `session/load`。
- **按消息/轮次 Fork**：在历史与实时助手消息上保留上游 `acpMessageId`，Host 声明 `agent.acp.fork.message.v1` 后可将 `session/fork.messageId` 映射为 `_meta.jetbrains.air.fork.messageId`；非 `antigravity` 后端收到 `messageId` 时 fail-closed 返回 `METHOD_NOT_ALLOWED`。
- **上下文占用与实时同步**：历史回放中的 `usage_update` 随 `dsh/sessionHistory.contextUsage` 透传；`session/prompt` 结果兼容 `_meta.antigravity.turnUsage`（含 snake_case 字段）；Client 实时消费 `session_info_update`、`model_selection`、`current_model_update`、`config_option_update`，并在审批卡片上摘要展示 `toolCall.content` diff 块与 `autoReview` 升级原因。

### OpenCode 与原生归档

Host 通过 `opencode acp` 标准握手接入，优先探测官方安装目录、OpenCode Desktop 自带 CLI 与 PATH：Windows 为 `%LOCALAPPDATA%\Programs\ai.opencode.desktop\opencode-cli.exe`，macOS 为 `/Applications/OpenCode.app/Contents/Resources/opencode-cli`（或用户目录下的 `Applications/OpenCode.app/Contents/Resources/opencode-cli`），Linux 为 `/usr/share/opencode/opencode-cli`。v1 npm 包为 `opencode-ai`，v2 为 `@opencode/cli`；运行前按同一命令的 `--help` 检测参数能力，不凭版本猜测接口。

仅当同时声明 `--hostname`、`--port`、`--mdns` 时，Host 在同一 ACP 进程启用 `127.0.0.1` 临时端口、`--mdns=false` 和每进程随机 Basic auth。三者均不支持时移除旧网络参数，使用纯 stdio；部分支持、检测失败或超限则明确拒绝启动，关闭后端会取消检测。不另起 opencode serve，也不暴露其 HTTP listener。

移动端仅在 OpenCode 的 `initialize` 明确返回图片输入能力时直传图片，每条最多 4 张、合计 8 MiB，给历史回放中的 Base64 和回答留出空间。未声明能力时保留工作区文件路径。新建会话显示后端确认的模式，启动参数中的模式仅作请求。旧会话续聊前由主进程加载，历史读取进程不持有会话控制权。

支持目录分页的 Host 按工作区每页返回最多 100 条会话。移动端最多读取 100 页，续页失败时保留原目录。已知空会话沿用占位规则，不能仅凭默认标题隐藏未知历史。OpenCode 回放不提供完整终态，Host 在内存中按会话和原生消息或工具 ID 关联最近 2048 条结果。无法匹配时不推断成功，移动端可复用同一会话同一原生消息的已知结果。

原生归档仅对有私有 HTTP API 的构建可用（已知 v1 1.19.3）；v2 2.0.32 为纯 stdio 路径，归档返回 `OPENCODE_ARCHIVE_UNAVAILABLE`，目录、历史和对话继续工作。Host 先校验原生会话，再仅 PATCH time.archived；不调用删除、不维护 Remote 归档索引，也不改 OpenCode 数据库。

HTTP 目标与认证不接受 Client 输入，禁止重定向，响应最多 64 KiB、单次 20 秒，进程关闭时中止请求。目录按页最多四路 GET 核对归档状态，遍历后再应用 limit；归档会话的可信 cwd 保留给只读历史。原生确认后才更新 Client 目录并发布 catalog.changed；加载、回复、模型修改和待审批与归档互斥。完整请求、错误与事件统一见[协议](protocol.md#agent-acp-domain)。

不提供解除归档或已归档列表；其他后端不能仅移除本地列表就返回归档成功。上游参考：[v1 原生归档](https://github.com/anomalyco/opencode/blob/v1.19.3/packages/app/src/pages/session/session-archive.ts)、[v2 ACP](https://opencode.ai/v2/docs/cli/acp/)。

OpenCode 历史回放通过独立临时进程执行，采用 120s `session/load` 预算并流式合并 `session/update`；多轮长会话按完整轮次从头部淘汰较早轮次，保留 8 MiB / 10,000 条折叠事件内的最近对话，单轮超 16 MiB（或 20,000 折叠事件 / 256 MiB / 500,000 原始更新防线）fail-closed 返回 `OPENCODE_HISTORY_TOO_LARGE`。网关将已识别的 OpenCode/Cursor 适配器错误转换为静态文案的 `RpcError`（保留错误码且不透传原始引导路径），Client 对 `dsh/sessionHistory` 与 `session/load` 采用 150s RPC 超时并映射本地化提示。

### Pi Agent（Issue #97，实验性）

在 Host 运行 `npm install -g @earendil-works/pi-coding-agent pi-acp`。先通过 `pi` 配置模型与授权并完成本机对话；Host 明确开启 Pi Agent 后，Remote 才检测并初始化。未安装或初始化失败时不可用，不影响其他后端；明确设置 `enabled: false` 或关闭 ACP 总开关时不启动。Remote 设置 → Agent 后端可关闭 Pi Agent。默认命令为 `pi-acp`，参数为空；`pi` 本身的 RPC 模式不是 ACP，不能将命令直接替换为 `pi`。

OpenAI 兼容端点通过 Pi 用户目录的 `models.json` 配置 `baseUrl`、`api`（如 `openai-responses`）和模型；密钥使用 Pi 私有凭据、环境变量或私有 credential command，不放入 Remote 配置。参考 [pi-acp 上游说明](https://github.com/svkozak/pi-acp)。

Pi 工作区使用 `pi:cwd:`，会话展示使用 `pi:`，需要 `agent.acp.pi.v1`。Host 通过标准 ACP `session/list` / `session/load` 发现目录、恢复历史，不读取 Client 本机的 Pi 文件。每个活动会话使用独立 wrapper，历史读取另用临时 wrapper，避免上游加载会话时关闭其他会话。Client 断线只释放订阅及归属，运行中的回复继续；恢复后从 Host 重新读取历史。不写 Harness SessionStore 或 Workspace 数据库。每个 Host Pi adapter 最多保留 30 个活动/已加载会话，另保留 catalog 与一个历史读取槽；满载时淘汰最近最少使用的空闲会话并关闭对应 wrapper。发起下一轮回复时自动重载；所有槽位都在使用时返回 `ACP_PROCESS_LIMIT`。历史采用 120s `session/load` 预算并流式合并 `session/update`：多轮长会话按完整轮次 FIFO 保留最近 8 MiB / 10,000 条折叠事件内的对话，单轮超 16 MiB（或 20,000 折叠事件 / 256 MiB / 500,000 原始更新防线）fail-closed 报错而非静默截断。

首版文字 Prompt、流式回复、Tool Call、中断与历史恢复通过 ACP 接入；Pi 工具按 Host 用户权限执行，不承诺额外的 Remote 工具审批隔离。模型与 Thinking 选项只来自适配器的实际 catalog，使用现有 `dsh/sessionModels` / `dsh/selectModel`，不向 Harness/Codex 添加端点。Windows、独立 Remote Web、Android 原生及加密跨设备验收需另行完成。

#### Pi 工具审批与历史读取边界

- Pi 默认使用 Host 用户的 OS 权限，**不会自动对每个内置工具请求审批**。若 Host 的 Pi 扩展在 `tool_call` 中等待 `ctx.ui.confirm`，pi-acp 会转成 `session/request_permission`；Remote 仅允许单次允许、拒绝或取消，按本次上游选项 ID 回传，不提供会话级永久授权。普通 Prompt 不会自动为 Pi 安装审批扩展。Pi 扩展 `select` 若把多个选项都编码为 `allow_once`，当前单次审批契约无法安全区分，保持拒绝，不把选择菜单伪装成工具授权。
- 历史从 Host 的有界 transfer 读取，用户/助手文本及工具结果映射为原生事件；工具调用和输出分开，保留失败状态、bash terminal 输出，连续文本 chunk 合并。目录/历史读取失败不能当成成功的空列表或空对话，也不能因此偷偷新建会话；并发读取同一会话历史共用一次请求。
- `pi-acp@0.0.34` 的 `session/load` 不重放原始 thinking、原始消息 ID/时间或完整工具输入。Remote 不读取 Pi 私有文件来绕过协议：使用稳定的投影消息 ID，未知时间记为 `0`，不宣称无损恢复。实时 Pi bash 输出预览最多保留 1,048,576 个字符，超限显式提示通过有界历史重新读取，而不是伪装为完整输出。
- 标准 catalog 的 `nextCursor: null` 表示正常结束，不应误报协议异常。

#### 恢复与重配的竞态边界

- Pi 初次 `session/load` 的文本、思考和工具通知属于历史回放，不发布至实时 stream；只合并匹配会话、上游确认的模型/Thinking 配置。load 期间的 callback 直接拒绝，加载成功后才接受 live 通知和审批。
- Android Pi/AGY 打开会话时不复用旧展示缓存作为新订阅的基线；有界历史返回后合并本次订阅期间收到的实时文本、工具及完成 catch-up，不用打开前的 `running` 值覆盖它们。历史失败显式报错；缺少共同 cursor/原始消息 ID 时只做有 ID/工具调用锚点的边界去重，不凭重复短文本猜测消息身份。
- Claude/Pi catalog 以及缓存 cwd 的目录校验绑定当前后端实例；每次异步读取返回后检查实例仍有效。重配、禁用或关闭期间迟到的旧 catalog 结果不得重建 authority，也不得被当成成功的空列表。
- Pi 首次准备 Prompt 的 cwd/load 尚未完成时也可取消；取消后不启动 Prompt，旧准备任务结束不会清除后续重试。已运行的回复仍通过上游确认停止，Client 断线本身不视为取消。Desktop 的 turn/assistant finish 区分正常完成、失败、中断与 token 上限；Android 恢复后端标签时独立校验 Pi/AGY 的可用性。

### Claude（Issue #125）

Host 注册后端 ID 为 `claude`，默认关闭，默认命令为 `claude-agent-acp`、参数为空。使用 [Claude ACP adapter](https://github.com/zed-industries/claude-agent-acp)，需用户在 Host 自行安装并完成 Claude 本机授权；Remote 不自动安装、不发起登录，也不发送 Cursor 专属 `cursor_login` 认证。`claude` CLI 本身不是 ACP 服务，不能配置为 `claude acp`。

Host 的 `acp.backends` 可配置 `{ "id": "claude", "enabled": true, "command": "claude-agent-acp", "args": [] }`，也可指定绝对命令路径与 `cwd`。Host 已接通独立 ACP gateway 的初始化、会话、文字 Prompt、中断、上游 catalog 与有界历史恢复，复用连接归属、单次审批和热重配边界；Desktop/Android 已接入 Claude 工作区、历史、文字会话与模型选择，模型与 effort 仅来自上游 catalog 并等待切换确认。工作区前缀为 `claude:cwd:`，会话前缀为 `claude:`；所有投影仅保留内存。支持直接 Files/Terminal 访问，复用 Host 工作区路径隔离与终端权限设置；Claude 图片输入暂不支持；独立 Remote Web、APK/真机及加密跨设备 E2E 仍待验收。


#### 审批、中断与历史边界

Host 按上游 `options[].kind` 映射唯一的单次 `optionId`，不硬编码拒绝 ID。审批绑定连接、会话、后端和进程实例；跨连接、持久授权、任意 result、重放、歧义选项及无主请求均拒绝。断线或重配使旧句柄失效。

Claude 会话与目录来自上游标准 `session/list`；无效 envelope、异常/循环 cursor 或超过 100 页仍未完成的分页显式失败，合法空列表保持为空。Host 对其 cwd 执行 realpath/目录校验，`session/load` 不接受 Client 自报 cwd。未知会话历史失败前不预占会话所有权。历史通过独立临时 adapter 的 `session/load`（120s 预算）replay 获取，再流式转换为文本、推理和工具调用/结果事件，不读取 Claude 私有 transcript。多轮长会话按完整轮次淘汰较早轮次（软窗口 8 MiB / 10,000 条折叠事件），单轮超 16 MiB（或 20,000 折叠事件 / 256 MiB / 500,000 原始更新防线）或上游错误显式失败；历史请求不参与工具审批，遇到请求直接拒绝/取消。同一 Host 最多保留 30 个 live/loading Session、一个 history reader；满载时优先淘汰没有前端订阅的空闲会话，后台声明支持 `session/close` 时会尝试释放相应会话。所有槽位都在使用时返回 `ACP_PROCESS_LIMIT`。同一已加载 Session 重复 load 本地短路，不重放污染 live stream。未知时间用 `0` 和稳定投影 ID，不宣称恢复上游未提供的原始时间/消息 ID。

### Hermes Agent（Nous Research）

Host 注册后端 ID 为 `hermes`，默认**关闭**（未安装 Hermes 的 Host 不会被触发拉起），默认命令 `hermes`、参数 `["acp"]`。

Hermes 自带标准 ACP 服务端（`hermes acp`，另有 `hermes-acp` 兼容入口），因此不需要额外的 adapter 或协议转换：

```yaml
acp:
  backends:
    - id: hermes
      enabled: true
      command: hermes   # 或 hermes-acp（此时 args 留空）
      args: [acp]
```

- 认证：Hermes 使用 Host 本机已有的 provider 与密钥配置，不向 Client 发起登录；Remote 只在初始化时发送 `initialize`，不发送 `authenticate`。
- 目录与会话：`session/list` 按 cwd 列出 Hermes 已持久化的会话（标题、更新时间），`session/load` 在响应前回放历史。
- 历史：由独立进程读取（120s `session/load` 预算与流式轮次折叠：软窗口 8 MiB / 10,000 折叠事件，多模态单轮硬上限 48 MiB / 20,000 折叠事件）并转换为原生事件，模型来源标记为 `hermes`，不写入 Harness SessionStore。
- 模型：`session/new`（或 `session/load`）返回的 `models.availableModels` 即 Host 上的 Hermes 模型清单，切换走标准 `session/set_model`。
- 审批：Hermes 自己的审批策略决定何时请求确认，危险终端操作会通过 `session/request_permission` 交给 Client 单次允许/拒绝。
- 图片：支持多模态图片 Prompt，图片作为标准 ACP `image` 内容块随文本一起透传至 `hermes acp`，规格与 AGY 一致（PNG / JPEG / WebP / GIF，单张最多 8 MiB、边长不超过 8192、像素不超过 4000 万，每条消息最多 4 张）。与 AGY 不同，Hermes 直接内联 base64，不写 Host tmp 缓存，因此不存在缓存过期问题。
- 直接 Files/Terminal 使用 Host 共享 ACP workspace tools，受可信 cwd、连接归属、路径隔离与终端开关约束；这与 Agent 自己执行工具相互独立。

### Kimi Code（Moonshot AI）

Host 注册后端 ID 为 `kimi`，默认**关闭**（未安装 Kimi Code 的 Host 不会被触发拉起），默认命令 `kimi`、参数 `["acp"]`（探测 `~/.kimi-code/bin/kimi`、`~/.local/bin/kimi` 等安装路径与系统 `PATH`）。

在 Host 的 **Remote 设置 → 更多 Coding Agent → Kimi** 中点击 **安装配置**，会先扫描本机已有 CLI。找不到时通过 npm 全局安装官方包 `@moonshot-ai/kimi-code`，找到可执行文件后保存其绝对路径并启用后端。

Kimi Code CLI 自带标准 ACP 服务端（`kimi acp`）：

```yaml
acp:
  backends:
    - id: kimi
      enabled: true
      command: kimi
      args: [acp]
```

- 认证：使用 Host 本机已有的 `kimi login` 凭据，不向 Client 发起登录；Remote 只在初始化时发送 `initialize`，不发送 `authenticate`。
- 目录与会话：`session/list` 按 cwd 列出 Kimi 已持久化的会话，`session/load` 在响应前回放历史。Kimi 对已打开会话持有单进程排他锁，空闲复读复用同一活进程并屏蔽重放通知；回放采用 120s `session/load` 预算与流式轮次折叠（软窗口 8 MiB / 10,000 折叠事件，多模态单轮硬上限 48 MiB / 20,000 折叠事件），期间流式过滤 Kimi 在用户消息后自动附带的合成 `<system-reminder>` 分片，不写入 Harness SessionStore。
- 模型、Thinking 与模式：通过 `configOptions`（`model`、`thinking`）与 `modes`（`default`、`plan`、`auto`、`yolo`）提供与确认切换。
- 审批与图片：通过 `session/request_permission` 做单次允许/拒绝；支持与 AGY/Hermes 相同规格的内联 base64 多模态图片 Prompt，不写 Host tmp 缓存。
- 直接 Files/Terminal 使用 Host 共享 ACP workspace tools，受可信 cwd、连接归属、路径隔离与终端开关约束。

### GitHub Copilot CLI

Host 注册后端 ID 为 `copilot`，默认**关闭**（未安装 GitHub Copilot CLI 的 Host 不会被触发拉起），默认命令 `copilot`、参数 `["--acp"]`（探测 `~/.local/bin/copilot`、npm 全局路径、`WinGet` 常见路径与系统 `PATH`）。

在 Host 的 **Remote 设置 → 更多 Coding Agent → Copilot** 中点击 **安装配置**，会先扫描本机已有 CLI。找不到时通过 npm 全局安装官方包 `@github/copilot`，找到可执行文件后保存其绝对路径并启用后端。

GitHub Copilot CLI 自带标准 ACP 服务端（`copilot --acp`）：

```yaml
acp:
  backends:
    - id: copilot
      enabled: true
      command: copilot
      args: [--acp]
```

- 认证与就绪分离：`copilot login` 或 Host BYOK 模型提供商配置由 Host 本机管理；Remote 在初始化时发送 `initialize`（主交互进程声明 `_meta["github.com/copilot"].interactive = true`，历史只读子进程不携带该标记），不发送 `authenticate`。由于 Copilot CLI 未登录时 `initialize` 与 `session/list`（返回 `[]`）仍会成功，诊断在会话创建/加载/发送成功前保持 `authStatus: "unknown"`，仅在 `session/new` / `session/load` / `session/fork` / `session/prompt` 或 `history()` 成功时确认 `authenticated`；当上游返回 JSON-RPC 鉴权/BYOK 错误时转为 `auth_required`（注意 Copilot CLI 1.0.128 若将本地 provider 报错作为普通 `agent_message_chunk` + `end_turn` 返回而非 JSON-RPC error，则不会触发 `auth_required`）。`_meta["terminal-auth"].args` 会经主机路径与凭据参数脱敏后上报，`command` 原始路径不上送。
- 新建会话的历史：Copilot 主进程拒绝重复加载已打开的会话，独立进程也可能找不到空会话。Host 仅对当前进程通过 `session/new` 新建的会话返回空历史，并从主进程读取模型、模式和命令。首轮生成期间由实时流提供消息。首次发给 CLI 的 `session/prompt` 结束后（含失败或取消），恢复独立进程读取，保留上游错误。分叉和重新加载的会话始终走正常历史读取流程。
- 模型、推理强度与模式：通过 `configOptions`（`model`、`thought_level` / `reasoning_effort`、`mode`，当 `configOptions` 无模型列表时兼容 `models` 回退）提供与确认切换；`#autopilot` / `autopilot` 模式会被过滤并拒绝切换。若已有会话加载或分叉时处于 `#autopilot` 或 `allow_all != "off"`，主交互客户端会按 fail-closed 策略先重置为安全模式再关闭 `allow_all`，上游未确认即抛出 `COPILOT_UNSAFE_SESSION_STATE`；只读 `history()` 子进程不会修改磁盘上的会话状态。
- 审批、斜杠命令与图片：通过 `session/request_permission` 做单次允许/拒绝（不开启 `allow_all` 与只读 shell 自动批准）；高风险斜杠命令（`autopilot`、`allow-all`、`allow_all`、`permissions`、`add-dir`、`cwd`、`sandbox`、`yolo`）会从 `available_commands_update` 菜单中过滤并在 `session/prompt` 层以 `METHOD_NOT_ALLOWED` 拦截；当前 v1 仅开放文本交互，不包含在多模态图片白名单内。
- 直接 Files/Terminal 使用 Host 共享 ACP workspace tools，受可信 cwd、连接归属、路径隔离与终端开关约束。

## 共享运行时与投影

内置和自定义 ACP 共用工作区排序。默认按最近活跃时间展示，手动拖动后由 Host 在 ACP 独立存储中按后端保存顺序。
排序只调整目录的显示位置，列出其他目录不会创建会话。工作区内的手动会话顺序按 Host、后端和工作区隔离，
保留在客户端运行时内存中，重启客户端服务后失效。

ACP 在后台启动，各后端独立初始化，不阻塞 Harness Remote 注册和 Client 初始化。
能力声明表示已启用的协议支持，`workspaceTypes.available` 表示实际就绪；关闭期间会清理
正在启动的 CLI，迟到的初始化结果不得重新注册实例。后端配置保存后立即生效，仅更新发生变化的后端。

`enabled: false` 的后端（包括 `cursor.enabled` 或 `acp.backends` 条目的 `enabled: false`）
在启动、重试与重新配置后都不会被 spawn，也不进入 capability、`workspaceTypes` 或
`availableBackends`。Client 显式请求一个被配置关闭的后端时返回
`ACP_BACKEND_DISABLED`（消息为 `The <backend> ACP backend is disabled by configuration.`），
而不是把它报告成普通的 `CURSOR_UNAVAILABLE` 故障。

Pi / Claude / Hermes / Kimi / Copilot 复用 Cursor 的 stdio adapter，因此它们的进程失败（含二进制缺失、
初始化失败、退出、超时与通信错误）使用各自的后端前缀，例如 `PI_BINARY_UNAVAILABLE`、
`CLAUDE_BINARY_UNAVAILABLE`、`HERMES_BINARY_UNAVAILABLE`、`KIMI_BINARY_UNAVAILABLE`、`COPILOT_BINARY_UNAVAILABLE`，日志前缀同样为
`Pi ACP ...` / `Claude ACP ...` / `Hermes ACP ...` / `Kimi ACP ...` / `Copilot ACP ...`。禁用的 Cursor 后端不会因这些
后端复用同一 adapter 而出现在启动日志里。

AGY 使用自己的原生 adapter（`AntigravityAcpError`），其进程失败同样使用 `ANTIGRAVITY_` 前缀
（例如 `ANTIGRAVITY_BINARY_UNAVAILABLE`、`ANTIGRAVITY_EXITED`）。设置页与 `agent.acp.*`
诊断按该后端自身的错误码上报，不会退化成通用的 `CURSOR_UNAVAILABLE`。

设置页根据 Host 上配置的命令及运行时支持的候选位置检测后端是否可发现。
检测不可用时工作区开关显示关闭并禁用；手动检测失败会保存该后端的关闭状态，
并立即更新 Host 运行时，适用于 Cursor、AGY、CodeX 和自定义 ACP 条目。
重新检测通过后可以手动开启，不自动恢复为开启。命令可发现不代表已登录或协议就绪，
真实 Remote 可用性仍以 `workspaceTypes.available` 为准。

## Web 兼容边界

共享浏览器投影接收标准 `session_info_update.title`。OpenCode 的标题生成独立于回复，
V2 ACP 未必转发原生 rename，因此回复后以有界重试在二十秒内恢复列表标题；关闭投影
取消重读。`New session - <ISO 时间>` / `Child session - <ISO 时间>` 视为占位，
原生标题缺失时仅在内存中使用首条提问前 60 个字符，打开历史时同样恢复；后续正式标题
可替换临时标题，但占位、迟到读取不能覆盖较新的投影，手动改名优先。不写 OpenCode
或 Harness 数据库。独立 Remote Web 需同步该投影后部署，不能视为线上已生效。

Web、Desktop 和 Android 共用独立 `agent.acp.*` RPC / stream / transfer / event。
`dsh/` 扩展只存在于 ACP call 内，不注册到 Harness 或 Codex 业务 API。
`virtual-harness.ts` 是可在浏览器使用的内存 UI 投影，不读取本机 AGY 文件；工作区和历史
由 Host ACP 返回。AGY 工作区仅接受 `antigravity:cwd:` ID，不兼容旧 `cursor:cwd:` ID
或无前缀路径。Cursor / AGY 分别需 `agent.acp.cursor.v1` / `agent.acp.antigravity.v1`；
`agent.acp.v1` 仅表示公共数据面，不据此推断后端。不提供早期 ACP 配置或工作区 ID 的迁移；该限制不表示 ACP 尚未实现或发布。
独立 Remote Web runtime 的接入和跨设备 E2E 仍待在独立 Server 仓库验证。

## 新增与自定义 ACP 后端

已在配置中添加并通过 `settings.acp.add` 注册的自定义标准 ACP 后端（排除保留名 `codex`/`harness`/`acp`、内建 ACP ID 与 JS 原型链保留名）会通过标准 stdio ACP `initialize` / `session/*` / `dsh/*` 接入网关、工作区发现与内存投影。如需定制非标协议或专属行为，仍需按以下步骤实现独立 adapter：

1. **实现进程 adapter**：参考 [cursor-process.ts](../packages/plugin/src/acp/adapters/cursor-process.ts) 的 `start / close / isReady / call / respond / respondError / onInbound / onUnavailable` 契约，在 `acp/adapters/` 实现固定后端 ID、请求关联、通知与退出清理。原生 ACP 可参考 Cursor；其他协议需像 AGY 一样明确适配。
2. **注册 Host 生命周期**：在 [gateway.ts](../packages/plugin/src/acp/gateway.ts) 接入后端创建、支持列表、后台启动、就绪检测和 reconfigure。关闭时取消启动，迟到初始化不能重新注册；不可用后端不能静默降级。
3. **定义安全契约**：在 [method-policy.ts](../packages/plugin/src/acp/method-policy.ts)、共享 Protocol 和 [协议](protocol.md) 同步固定方法、字段、backend capability、工作区/会话 ID 和限额。按连接隔离 stream、transfer 和审批；不扩大 Harness 或 Codex allowlist。
4. **接入工作区与展示**：在 Host 实现 backend 明确的 catalog 和 session scope，Client 只消费 Host 接口。更新 [虚拟 carrier](../packages/plugin/src/acp/virtual-harness.ts)、Client 类型/就绪判断和 Android 内存投影；不引入 Node 依赖到浏览器，不写 Harness 持久化。
5. **接入可选能力**：历史、图片、模型和只读文件/终端分别声明 capability。工作区工具必须使用 Host 验证的会话根、固定 endpoints 与终端输入权，不能接受任意 Client cwd 或通用文件上传。
6. **验证核心边界**：覆盖 allowlist、后端/会话归属、权限、RPC/事件顺序、启动中关闭和断线恢复；真实跨设备、目标 runtime 和 CLI 验收单独记录。展示、文案、布局不单独新增测试。

新增后端是源码开发工作，不能把未经实现的注册项列成已支持产品。Codex 继续使用独立领域，当前不迁入 ACP gateway。

## 实现入口

| 文件 | 职责 |
| --- | --- |
| [gateway.ts](../packages/plugin/src/acp/gateway.ts) | 后端生命周期、归属与审批 |
| [method-policy.ts](../packages/plugin/src/acp/method-policy.ts) | 固定方法和参数 schema |
| [cursor-process.ts](../packages/plugin/src/acp/adapters/cursor-process.ts) / adapters/ | 进程 adapter 契约与实现 |
| [peer-bridge.ts](../packages/plugin/src/acp/peer-bridge.ts) | 每连接流与 transfer |
| [virtual-harness.ts](../packages/plugin/src/acp/virtual-harness.ts) | 浏览器/Desktop 内存展示 |
| [acp-client.ts](../packages/client-core/src/acp-client.ts) | 共享 Client |

核心约束是可信 cwd、后端/会话/连接归属、单次审批、历史与 live 隔离及重配代次校验。剩余平台与长连接工作统一见 [TODO](TODO.md)。
