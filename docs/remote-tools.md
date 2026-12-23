# Remote Tools injection

The Host plugin can expose its `remote_*` tools to the local Harness session. These tools let a session discover trusted Remote Hosts and workspaces, then perform explicitly requested operations such as reading sessions, sending messages, waiting, uploading, or downloading files.

Injection is **enabled by default**. Each session starts with only `remote_list_hosts`. Finding at least one online Host, or sending an `@Host` mention selected in the composer, makes the remaining 14 tools available to that session. The full definitions total about 8,000 characters. Activation lasts for the lifetime of the local Agent. A restored Agent can discover Hosts again. Harness versions without scoped registry inclusion or conditional registration expose all 15 tools at startup.

Turn off **Inject Remote Tools** in the detailed Remote settings when a session should not receive these tools. The setting is stored with the Host profile and takes effect after restarting the Host. Disabling it removes the tools from newly started sessions; it does not revoke existing Remote authorization or change the encrypted transport.

The tools are bounded by the same account, device trust, workspace authority, permission, and operation receipt checks as the native Remote UI. Tool descriptions treat Host and workspace names as untrusted data, and mutation tools require user authorization and an operation ID.

中文说明：Host 插件可以把 `remote_*` 工具注入本地 Harness 会话，用于发现受信任的 Remote Host/工作区，以及在用户明确请求后读取会话、发送消息、等待、上传或下载文件。该开关**默认开启**。会话起初只加载 `remote_list_hosts`。发现至少一台在线主机，或发送在输入框选取的「@主机」后，当前会话才加载其余 14 个工具。全部定义约 8 千字符。恢复会话后可以重新发现主机；不支持按需加载的旧版 Harness 启动时直接提供全部工具。

在详细 Remote 设置中关闭「注入 Remote Tools」即可停用，重启 Host 后生效。关闭只影响新启动会话中的工具注入，不会撤销已有授权或改变加密连接。

Codex 工作区也会出现在发现结果中。请从 Remote 侧栏打开这些工作区；Agent 会话工具当前支持 Harness 与 ACP。

### ACP 会话

在调用端和目标 Host 更新插件后，先通过 `remote_list_workspaces` 选取 ACP 工作区，再把返回的 `hostId`（来自响应顶层）、`backend`、`workspaceId` 交给 `remote_create_session` 或 `remote_list_sessions`。用返回的 `sessionId` 调用 `remote_send_message` 发起文字任务。`remote_wait_sessions` 可以同时观察 Harness 和 ACP 会话，看到 `needs_user_input` 时在原生客户端处理审批。后台临时连接关闭后，待审批请求按 Host 配置的断线保留时间处理。通过 `remote_read_session` 分页读取历史，或通过 `remote_interrupt_session` 请求中断。发送回执为 `accepted` 表示 Host 已接收，执行结果以会话历史为准。

### 桌面端手动管理远端 Agent

DSH 侧栏和 Remote 菜单中的「远端 Agent」入口已暂时关闭，不影响 Remote Tools 注入。以下说明供工作台恢复开放后参考。

登录 Remote 后，按主机、后端和工作区选择目标。可为常用工作区添加收藏别名。关闭「注入 Remote Tools」不影响手动管理，仍需有效的 Client 授权和目标主机信任。

- **派发**。选择已有会话后先核对历史，也可以在工作区点击「新建并发送」。新建和发送是两个独立操作，创建后发送失败会保留新会话。Harness、ACP 和 Codex 均可在工作台内新建会话、发送与排队（Harness 忙时同步服务端队列并支持插话；Codex 与 ACP 忙时进入本地队列并在空闲后自动续发，其中 Codex 支持插话，ACP 仅排队自动续发）。
- **关注**。切换标签或回到本地对话不切换前台主机。侧栏数字统计需要处理的已关注会话。关闭标签仍会继续关注，取消关注不会中断执行。只有明确选择「中断」并确认后才会请求停止。已有修改和排队消息可能保留。
- **处理**。点击提醒可定位详情。选择「去处理」或「打开原生会话」会切换前台并重新加载窗口，请在原生会话中处理审批和问题。重新加载、注销或切换身份会清空内存中的草稿和历史。工作台只在本机按账号和设备保存收藏、别名和关注标识。
- **核对**。「已接收」仅说明主机接收了操作，空闲也不代表任务已完成。遇到结果未确认，请先核对回执、会话列表和历史。插件重启后可能查不到原回执，不能据此判断操作未执行。工作台不会自动重发。
