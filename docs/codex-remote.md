# Codex Remote 技术说明

本文记录 Codex Remote 的实现边界、配置方式和当前验证状态。用户入口请看根
[README](../README.md)；线协议和安全约束以 [Remote Protocol v1](protocol.md) 为准。

## 定位

Codex Remote 是现有 Remote Plugin 内的实验性可选领域，不是独立插件，也不是 Server runtime。
它复用 Remote 已有的账号授权、Host 选择、端到端加密连接和客户端入口，让用户在远端设备上打开
Host 上的 Codex 项目。

Remote 只做展示和操作转发。Codex 的 Thread、Turn、History、运行状态和审批状态继续由 Codex
App Server 管理；Remote 不导入、不复制，也不另建一套 Codex 数据库。

## 用户界面

连接 Host 后，Remote 工作区选择器可以展示 Codex 工作区。用户选择后继续使用现有 Harness 或
Android 会话界面：

- Desktop 复用 Harness 原生 Workspace、Session、Conversation、Composer、工具卡片和审批控件。
- Android 复用移动端已有 Workspace、Session、Chat、模型、权限、图片、停止和审批控件。
- Desktop Remote 选择器和 Android Workspace 页面都可选择 Host 上的真实目录并新增 Codex 项目。
- 不增加独立 Codex 页面、本地模式入口或第二套 Thread 导航。

虚拟 Workspace 和 Session 只存在于内存展示层。退出 Codex 模式、切换 Host 或断开连接时，对应
展示状态、订阅和审批状态都必须销毁。工作区首帧同时提供对应的内存 Environment，
后续更新先同步 Environment 再同步 Workspace，以保持原生侧栏的工作区分组。

## 与 Codex 桌面端、CLI 切换同一对话

使用 Remote 时，建议按需完全退出正在使用同一对话的 Codex 桌面端或 CLI，避免写入占用冲突；
若提示对话正在其他客户端中使用，退出对应客户端并等待占用释放后重试即可。

同一 Thread 同时只能由一个 Codex 进程持有写入占用。Remote 仅查看已有历史不会主动恢复
Thread；发送消息、新建或恢复 Thread 时可能获取占用。回复完成但仍停留在该 Thread 时，
Remote 会保留占用。

从 Remote 切回本机时，先切换到另一条对话或关闭远程页面。最后一个观察者离开后，Host
自动退订并释放空闲 Thread；运行中的 Turn、活动 Goal 和未决审批会延后释放。
Goal 自动续轮期间即使暂时空闲也会保留，直到 Goal 完成或停止且当前 Turn 收尾后再释放。
多个远程客户端观察同一 Thread 时，只关闭其中一个不会释放。

新建后尚未发送消息的 Thread 可能只存在于 App Server 内存中。创建连接仍在线时，切换对话会保留
这类空会话，直到首轮开始、成功归档、创建方明确退订或断开连接。退出虚拟工作区时，客户端会
退订其余空会话。重新打开时仍须通过当前工作区校验。

Host 为本次运行中新建且尚未命名的 Codex 会话，在首条文字消息提交成功后后台生成简短标题。
生成使用同一 Codex binary、账号和会话模型，在独立 App Server 进程的临时会话中执行；禁用工具、
MCP、技能、插件、hooks 和环境访问，仅请求结构化标题。辅助进程不进入 Remote 的会话或审批流，
完成、失败、超时、创建连接断开或后端重配时回收。并发任务有界，失败保留首条提问预览，
不会重发用户消息或自动重试命名，也不扫描或补改已有会话。

保存前重新校验工作区归属和当前标题，通过官方 `thread/name/set` 保存到 Codex，再由现有
`thread/name/updated` 同步各端。通过 Remote 手动改名会取消待完成的生成任务；已提交的自动改名
先收尾，再执行手动改名。其他 Codex 进程的改名通过通知和保存前读取尽量避免覆盖，但官方
改名接口没有条件写入参数，无法跨进程保证读取与写入之间的原子性。

各客户端的释放时机不同：

| 客户端 | 释放时机与使用建议 |
| --- | --- |
| Remote | 最后一个观察者离开且 Thread 空闲后自动释放；无需每轮对话退出。 |
| Codex 桌面端 | 切走不保证释放。桌面端版本 `26.1111.21308` 会缓存最多 10 条符合条件的普通非活动 Thread，通常在非活动 3 小时后退订，超量时优先清理最旧的；活动视图、观察者或任务可继续保留。需要立即交接时，可在其他任务结束后完全退出应用。 |
| 交互式 CLI | `0.167.1` 在成功新建或切换普通会话时主动退订旧 Thread；语音、侧边会话及保留的后台任务等有例外。正常退出本地 CLI 会关闭其内嵌 App Server；仅切换终端标签页不会退出会话。 |
| `codex exec` | `0.167.1` 正常任务结束时退订并关闭内嵌 App Server。 |

桌面端与 CLI 的策略可能随版本变化。CLI 结论来自对应版本源码核对：
[切换退订](https://github.com/openai/codex/blob/rust-v0.167.1/codex-rs/tui/src/app/voice_owner.rs#L123)、
[退出](https://github.com/openai/codex/blob/rust-v0.167.1/codex-rs/tui/src/app/event_dispatch.rs#L3856)、
[exec 收尾](https://github.com/openai/codex/blob/rust-v0.167.1/codex-rs/exec/src/lib.rs#L1390)。
退订后还需等待 Codex App Server 完成原生卸载；退订请求返回并不代表占用已经释放。
Remote 仅给自身 App Server 设置零空闲卸载延迟，不改变桌面端或 CLI 配置，也不能替它们释放。
不要删除 `~/.codex/thread-writer-locks` 中的文件来抢占；真正的锁由进程文件描述符持有。

## Workspace 来源

可见 Workspace 优先来自 Codex App Server 的 `project/list`。当该接口不可用或没有可用根目录时，
Host 可以使用 `thread/list` 已返回的绝对 `cwd` 精确生成只读后备 Workspace。后备根目录的派生扫描
使用状态数据库全量列表（包含 `codex exec`/CLI 等非 vscode 血统与写入锁定的会话），因此这些会话的
`cwd` 在无项目根目录时同样可成为后备 Workspace；受保护路径检查仍先行排除敏感目录。

默认只显示授权工作区内的会话。在 Host 进程启动前设置环境变量
`DSH_REMOTE_CODEX_INCLUDE_PROJECTLESS=1`，可让已授权的远程设备查看和续聊本机
Codex 交互会话目录中未归档的非项目对话。仅在愿意与已配对设备共享这些对话时启用。
每次打开时重新核对会话 ID 和工作目录，保留受保护路径检查。该选项不会将会话目录
注册为项目。一个例外是无项目根目录时的后备 Workspace 派生：该既有机制以全量扫描
得到的会话 `cwd` 为根，派生根同时放行其下的目录浏览与新建会话，因此其覆盖范围
包含全部血统——与本开关无关，是否启用取决于 Host 上是否存在可用项目根。工作目录恰好为用户主目录的
旧对话仅支持预览，不允许续聊。取消变量并重启 Host 即恢复默认。

Go 默认不列出归档会话。可在 Host 设置 `DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS=1`，将授权工作区内
的归档对话以只读条目合并到历史列表。归档条目有独立的预览标识，不能用它续聊或取消归档。

Go 在线历史列表会遍历分页并按最后活跃时间倒序排列。优先使用 Codex App Server
的状态数据库列表并请求全部会话血统；旧版服务拒绝首个请求时先回退普通列表，仍被拒时再撤回
血统默认过滤。插件与移动端扫描会将降级保持到本次扫描结束（不混用游标家族）；`client-core`
的 `threads()` 为无状态调用，降级后的生效分页参数随结果返回，续页须原样回声。移动端离线缓存仍由客户端管理。

### DSH Go 单聊恢复（可选）

在电脑的 Remote 插件设置页开启「蜂窝模式」，点击标题展开，再打开「DSH Go 单聊历史与只读跟随」。该开关（`hive.goOwnerWatch`）默认关闭，仅在蜂窝模式开启时生效。保存后无需重启 Host，重新连接 DSH Go 即可按新设置订阅。升级前通过环境变量启用的用户需在设置页重新开启。

支持按会话订阅的 Go 客户端可恢复 Codex 单聊文字历史并只读跟随更新。部分版本的群聊列表可能不显示，关闭此子开关并重连即可恢复节点订阅。显式仅蜂巢连接不能读取个人会话。

- 打开获授权的 Codex 对话时只读取文字历史。普通预览仍有条数限制。单聊订阅按游标读取更早的记录，先发送有序快照，超出单页预算或传输槽已满时按顺序分批补齐。工具输出、附件内容、隐藏消息和静默自动化回执不进入文字历史。长对话需要与内容量相应的时间和内存，重连可能需要重新读取。
- 观察不会恢复线程或改变权限。只有用户明确发起续聊或发送消息、线程空闲且通过目录和会话校验后才能开始写入。归档与旧主目录预览只读。写入升级中止会释放本次新增的订阅。当前 Host 进程按设备、线程和消息 ID 保留已确认的提交回执 30 分钟。投递后若超时或断线，同一线程暂时不能再次投递，换 ID 或重连也不会重发。收到原生轮次结束通知，或重新读取历史确认对应轮次已结束后，才允许提交新消息。旧消息 ID 继续去重 30 分钟。
- 通过独立 App Server 观察桌面线程时按已保存的消息更新。仅对近期仍有活动、最后一轮缺少结束记录且时间线与最新条目吻合的情形推断运行中。持续两分钟无活动时可能回到空闲。状态不赋予另一个会话的停止和审批权限。
- 已经由该 Host 收到的公开文本增量可在私聊展示，重新订阅时先补齐草稿前缀，定稿替换草稿。另一个桌面进程私有的生成中正文不可通过轮询取得。

新增 Workspace 通过固定白名单中的 `project/create` 写入 Codex 项目目录。Host 只接受单个现存绝对
目录，并在调用 App Server 前执行 `realpath` 和目录类型校验；成功后 Client 重新读取 `project/list`，
不会把项目写入 DSH Workspace 存储。后备 Workspace 不支持此创建流程。

新建 Thread 的目录只能来自上述 authority root 内的真实子目录。Host 必须同时执行词法路径校验和
`realpath` 校验，拒绝 `..`、符号链接逃逸和 Client 自报的越界路径，也不得推测共同父目录。

## 实现与内存投影

Host 实现在 `packages/plugin/src/codex/`，Client 经 `CodexRemoteClient` 和每连接 bridge 访问固定 App Server 方法。Desktop 虚拟 carrier 不得将未知方法回落到本机 Harness。

Workspace 使用 `codex-workspace:project:`，Session 使用 `codex:<threadId>`；这些 ID 仅定位，不授予目录或 Thread 权限。Remote 不读取 `~/.codex` 私有 JSONL/SQLite，也不建立第二份数据存储。



Desktop 端会把 Codex Thread 映射成临时 DSH Session，把 History 和实时 frame 映射成原生 Session
事件。Android 端直接消费同一 Codex 领域，并只在移动端内存中生成展示投影。

实时投影覆盖 assistant、reasoning、plan、命令输出、文件输出、文件变更摘要、MCP progress、
Thread 状态和模型切换。Web Search、Subagent、Image、Compaction 和 Review Mode 复用原生工具卡片。
大段实时工具输出只保留有界内存窗口；文件 patch 只传递路径和变更类型，不把原始 diff 写成
Workspace 文件内容。

History 优先使用 Host 分页 `dsh/sessionHistory`，旧 App Server 才回退到 `thread/read(includeTurns:true)`；不能把失败当空历史。Host 按 DSH 消息边界分页后再传输。Client 只在当前可见 Thread 的标题、预览、目录和
标识中做本地搜索。

## 桌面工作区排序

拖动侧栏工作区时，提供项目管理能力的 Host 通过 `project/move` 保存原生项目顺序。由会话目录推导的工作区和不支持项目管理的 Host 只调整本地显示顺序，不会移动文件。工作区内的会话只能在同一工作区内排序。
本地顺序按 Host 隔离，保存在客户端运行时内存中，刷新列表和切换工作区时保留，重启客户端服务后失效。

## 桌面工作区指令

在输入框点「+」或输入 `/` 查看可用指令。`/permission`（权限）和 `/model`（模型）复用 DSH 的选择器。
`/status` 显示会话状态、模型和权限，`/fork` 创建分支并保留当前会话，可从会话列表打开新分支。
`/goal`（目标）查看目标，`/goal 目标内容` 设置目标，`pause`、`resume`、`clear` 分别暂停、恢复、清除目标。
指令说明、权限选项和新执行的指令结果跟随本地 DSH 界面语言，未支持的语言回退到英语。切换语言不会改写已有的会话内容。
开启只读 Git 能力后，`/diff` 显示未提交的改动，长内容会截断。

支持 `codex.commands.v1` 的 Host 还提供 `/compact`（压缩上下文）、`/review`（审查未提交改动）和
`/skills`（列出已启用的技能）。压缩和审查在当前会话空闲时启动，完成情况以 Codex 后续事件为准。
这些指令不接收附件。指令回显仅保留在当前连接的内存视图中，重新打开时以 Codex 原生历史为准。

## 操作与权限

Android 和 iOS 的目标面板支持编辑、暂停与继续目标。操作通过现有 `thread/goal/set` 提交，以上游确认的状态为准；断线或会话尚未就绪时禁用。受阻目标可以手动尝试继续，权限、用量或预算限制仍由 Codex 决定。操作失败不自动重试，也不作为普通 Prompt 发送。

Project create、Thread create、rename、archive、restore、prompt、interrupt 和 approval 操作都必须路由回 Codex App Server
的固定白名单方法。Remote 不能通过反射、任意 method name、process/config 入口或通用文件系统协议
扩权。

Host 仅将 Codex 已确认的当前权限作为 Thread 的生效设置。显式切换需上游确认，并同步给观察者。
普通发送和 fork 不重放客户端缓存的 preset，新 Thread 使用 `workspace-write`。仅查看历史或文件不会恢复会话。
桌面 Remote 和移动端打开对话时，若当前权限未知且有上次确认记录，可以请求 Host 恢复已卸载的 Thread。
Host 按 Thread 保存最多 256 条内存记录，App Server 重置后清空。恢复完全访问会取消后续命令的逐次审批。
以 Codex 实际返回的权限为准，未确认时仍显示 Host 设置，不强制改写已加载线程的策略。

文件预览与执行权限分开。Host 对每次读取和下载分块校验连接及 Thread 工作区，允许按绝对路径
读取 Host 用户主目录中的普通文件，例如 Downloads 中的图片。工作区和 POSIX 临时目录沿用原有读取范围。
外部文件拒绝隐藏路径、系统及应用数据目录、常见凭据和密钥文件、受保护存储及符号链接。
外部列目录和变更订阅仍被拒绝，写入和终端授权不变。

Codex 支持文本 Prompt，以及 Desktop 剪贴板粘贴或 Android 系统图片选择器提供的 PNG、JPEG、WebP、
GIF 图片 Prompt。长截图按单张总像素（最多 4000 万）和文件大小校验，图片走受限的加密分块传输。
Desktop 普通文件通过专用工作区上传通道写入当前
Codex 会话的工作目录，发送时将同一会话的上传回执转换为相对路径引用。上传不会覆盖已有文件。
Desktop 的「+」、拖拽或粘贴普通文件可能生成本机绝对路径引用。发送时，Client 会将这些引用和手动输入的绝对路径 `@file` 一并处理，上传本机文件并换成 Host 确认的相对路径。含空格的路径使用 `@"绝对路径"`。升级时需更新发消息的 Client 插件。
外部图片 URL 和由 Client 指定 Host 上传目录的操作不开放。

权限遵循 Remote 原有 Host 边界：同账号 membership、Host identity 固定、Noise 安全通道、自适应
传输和连接隔离都必须继续成立。虚拟 Workspace/Session 不得写入 DSH SessionStore、Workspace 存储、
Harness 日志或第二份 Codex 数据存储。

## 配置

Codex 默认关闭。可在 Remote 的 Agent 后端设置中开启。保存后热更新该后端，不需要重启整个 DSH。

```yaml
ds-harness-remote:
  codex:
    enabled: true
    binary: codex
```

`binary` 必须指向支持 `codex app-server` 的 Codex CLI。在 macOS 保持默认 `codex` 时，Plugin 会先
尝试当前 ChatGPT App 内置的 Codex，再回退到 `PATH`。Windows 先检查用户目录中的 Codex 构建，再查询当前用户注册的 Microsoft Store 包，最后尝试 `PATH`。显式配置的 binary 始终原样使用。

旧 `dsh-remote` 设置不再自动导入；已有旧配置应通过本机设置界面重新配置。身份与凭据目录迁移属于另一流程，见[接入指南](plugin-integration.md)。

## 当前验证状态

Codex Remote 已完成 Desktop 跨机、Android 真机、Web → Host、多客户端观察、大 History、Prompt、
approval、interrupt 和图片分块的真实设备验证，但仍以实验功能发布。后续恢复策略、跨平台矩阵和
长期稳定性以 [TODO](TODO.md) 为准；不应把 TODO 中的目标能力描述为已完成。

释放实现和关闭确认边界见 [协议说明](protocol.md#codex-app-server-domain)。


## Files、Terminal 与生命周期

`codex-workspace-bridge.ts` 将 Thread cwd 解析为独立工具 scope，不把 CodeX ID 当作 Harness agent，也不扩大 App Server allowlist。只读文件和终端使用固定 workspaceFiles / terminal 语义；路径、realpath、符号链接、尺寸、设备归属与连接输入权仍在 Host 校验。

CodeX / ACP 共用 Host `RemoteTerminalController`。有 subprocess 支持时使用 PTY；pipe fallback 不支持 resize 或 job control。屏幕恢复使用有界 xterm 快照，不回放原始输出；断线释放输入权而保留已提交进程，后端重配或关闭则等待清理。只有无持有者/follower 且持续明确 idle 两小时才回收，unknown/busy 不回收。具体字段及限额统一见[协议](protocol.md#codex-session-workspace-and-terminal-scope)。

切换 Host/领域、注销、断线或关闭后端清理对应内存载体、stream、pending waiter 和审批。热更新只影响变化的后端；迟到结果不能更新新实例，也不重放不确定 mutation。
