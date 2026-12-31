# Remote Tools injection

The Host plugin can expose its `remote_*` tools to the local Harness session. These tools let a session discover trusted Remote Hosts and workspaces, then perform explicitly requested operations such as reading sessions, sending messages, waiting, uploading, or downloading files.

Injection is **enabled by default**. Each session starts with only `remote_list_hosts`. Finding at least one online Host, or sending an `@Host` mention selected in the composer, makes the remaining 14 tools available to that session. The full definitions total about 8,000 characters. Activation lasts for the lifetime of the local Agent. A restored Agent can discover Hosts again. Harness versions without scoped registry inclusion or conditional registration expose all 15 tools at startup.

Turn off **Inject Remote Tools** in the detailed Remote settings when a session should not receive these tools. The setting is stored with the Host profile and takes effect after restarting the Host. Disabling it removes the tools from newly started sessions; it does not revoke existing Remote authorization or change the encrypted transport.

The tools are bounded by the same account, device trust, workspace authority, permission, and operation receipt checks as the native Remote UI. Tool descriptions treat Host and workspace names as untrusted data, and mutation tools require user authorization and an operation ID.

中文说明：Host 插件可以把 `remote_*` 工具注入本地 Harness 会话，用于发现受信任的 Remote Host/工作区，以及在用户明确请求后读取会话、发送消息、等待、上传或下载文件。该开关**默认开启**。会话起初只加载 `remote_list_hosts`。发现至少一台在线主机，或发送在输入框选取的「@主机」后，当前会话才加载其余 14 个工具。全部定义约 8 千字符。恢复会话后可以重新发现主机；不支持按需加载的旧版 Harness 启动时直接提供全部工具。

在详细 Remote 设置中关闭「注入 Remote Tools」即可停用，重启 Host 后生效。关闭只影响新启动会话中的工具注入，不会撤销已有授权或改变加密连接。

Codex 工作区也会出现在发现结果中。请从 Remote 侧栏打开这些工作区；Agent 会话工具当前支持 Harness 与 ACP。

`remote_send_message` 的可选参数 `mode` 默认为 `queue`（排队）。当用户明确要求纠正正在执行的 Harness 任务时，可传入 `mode: "steer"`，让会话在当前回合的下一步收到消息，无需中断当前回合。ACP 仅允许向空闲会话发送消息，传入 `steer` 会返回 `ACP_STEER_UNSUPPORTED`。

### ACP 会话

在调用端和目标 Host 更新插件后，先通过 `remote_list_workspaces` 选取 ACP 工作区，再把返回的 `hostId`（来自响应顶层）、`backend`、`workspaceId` 交给 `remote_create_session` 或 `remote_list_sessions`。用返回的 `sessionId` 调用 `remote_send_message` 发起文字任务。`remote_wait_sessions` 可以同时观察 Harness 和 ACP 会话，看到 `needs_user_input` 时在原生客户端处理审批。后台临时连接关闭后，待审批请求按 Host 配置的断线保留时间处理。通过 `remote_read_session` 分页读取历史，或通过 `remote_interrupt_session` 请求中断。发送回执为 `accepted` 表示 Host 已接收，执行结果以会话历史为准。
