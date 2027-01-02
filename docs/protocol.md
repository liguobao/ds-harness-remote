# DSH Remote Protocol v1

当前 carrier 边界：Host 插件、随包 Remote 客户端和 Android 已移除 Harness `0.1.1-rc.2` ApiProxy 兼容。请使用提供官方 Typert Remote carrier 的 Host；仅提供 ApiProxy 或不支持能力发现的旧 Host 会被拒绝，不再降级。CodeX/ACP 保留独立数据面，Desktop 内存投影统一使用 Typert。Remote Web 按其实现范围维护。
`harness.api.*` 方法/事件/capability 的以下定义仅保留为历史线协议与旧 Client 类型契约；当前 Host 不注册这些方法，调用返回 `METHOD_NOT_FOUND`。

状态：维护中的 v1 线协议；实现支持通过 capability 协商，不以文档示例或软件版本推断
协议版本：`1`
实现状态：**当前仓库实现 Client/Plugin 侧协议与最小单账号 Server（可配置 WebRTC / TURN 和加密 Relay）；完整 Server 由独立项目实现**

### Claude ACP Host 实验性接入（Issue #125）

`claude` 是独立 ACP backend ID，默认关闭，只使用现有加密 `agent.acp.*` 数据面及固定方法 allowlist；`initialize`、`session/new`、`session/prompt` 的 backend 可显式选择 `claude`。不得按命令名称猜测后端或在其不可用时回退到 Cursor。Host 使用本机预授权的 `claude-agent-acp` stdio adapter，不发送 Cursor `authenticate(cursor_login)`。权限响应仍仅允许现有单次允许/拒绝契约。Host 通过固定 `dsh/workspaceList` / `dsh/sessionList` 使用上游 ACP `session/list` 的分页目录与 Session authority；只接受 Host realpath 验证的真实 cwd。Claude `session/load` 必须显式指定 backend，并由 Host catalog 或本机已创建的 Session 确认 cwd，不能接受 Client 自报路径；活动回复期间禁止重新 load，独立 history 读取不受此限制。`dsh/sessionHistory` 可使用 `claude:<native-session-id>`，前缀必须匹配 backend；历史只经独立临时 ACP process 的 `session/load`（120s 超时）replay 获取，不读本机 transcript 文件，采用流式增量折叠并按完整轮次淘汰较早轮次（保留 8 MiB / 10,000 条折叠事件软窗口，单轮超 16 MiB / 20,000 折叠事件硬上限或 256 MiB / 500,000 原始更新防线 fail-closed 返回 `ACP_HISTORY_TOO_LARGE`），读取失败不得返回成功的部分历史或伪造空历史。保留最多 30 个 live/loading Session，以及一个临时 history process；重复 load 不重放污染 live stream。`session/cancel` 使用标准无请求 ID 的 notification；Gateway 同步撤销该会话待审批句柄并隔离迟到权限请求，其他会话/后端不受影响，最终完成状态由上游 `cancelled` 确认，不伪造停止成功。Claude Desktop/Android 使用 `claude:cwd:` 工作区与 `claude:` 会话前缀，仅作客户端内存投影。模型目录与切换复用下述固定 `dsh/sessionModels` / `dsh/selectModel`，Claude 图片输入暂不支持；直接 Files/Terminal 复用 Host 共享工作区桥接及路径、连接和终端归属校验。恢复会话发送 Prompt 前，Host 必须使用可信 cwd 加载；准备期间取消不启动迟到回复，也不清除后续重试。加密跨设备及原生设备验收仍待完成。

## 0. 文档地位与仓库边界（规范性）

本文必须保留，是 Host Plugin、所有 Remote Client、共享协议包和外部 Server 的唯一线协议契约。

当前仓库负责：

- `packages/protocol` 的类型、schema、编解码和版本校验
- Plugin 的官方 Typert / Session V3 tunnel、加密、重连和 capability 行为
- Android / iOS 共享 Client、HarmonyOS 原生 Client、Browser Launcher 和协议互操作向量

`apps/server` 实现本文的单账号注册/刷新、设备发现、Control、WebRTC signaling/TURN credential 与 Relay 子集；范围见 [最小 Server](../apps/server/README.md)。其余多账号、主机匹配码、Browser 授权、独立 Relay attach/resume 与 Admin 能力仍属于独立 Server，不得把未实现的能力声明为可用。

任何与本文不一致的示例代码都视为未完成实现，不能反向修改协议语义。退役的 Android 自定义业务 RPC 不兼容；破坏现有线协议兼容性的变更必须提升协议版本。

## 1. 范围

DSH Remote Protocol 定义 Host Plugin、DSH Remote Server 和 Remote Client 之间的互操作边界，包括：

- 设备注册和 Server credential
- 账号授权与 Host/Client membership
- Host 账号密码或一次性主机匹配码接入
- Remote Web 授权换取 Browser Launcher 独立设备凭证
- WebSocket authentication
- WebRTC signaling 与 Relay routing
- Host/Client 端到端安全通道
- 历史 rc.2 ApiProxy 线协议定义（当前 Host / Android 已移除）
- 官方 Typert Remote 的 unary、stream 与 `$events` 双向事件 carrier，当前支持的 Harness 基线见[兼容性说明](compatibility.zh.md)
- reconnect 与原生 stream 重建
- capability 与版本协商
- 错误码、限制和安全不变量

Admin API 不属于 E2EE Remote Protocol。它是同站点的独立 HTTPS API，定义在 [server.md](server.md)。

## 2. 规范术语

本文的“必须”“禁止”“应该”“可以”是规范性要求。

- **Host**：运行 DeepSeek Harness 与 `ds-harness-remote`（或同版本 TUI 组合包）的设备。
- **Client**：通过 Remote transport 控制 Host 的 Desktop Harness、Android、iOS、HarmonyOS 或 Remote Web；
  Browser Launcher 只注册 `role=client` device 以发现 Host，本身不是 Remote Client runtime。
- **Server**：负责账号授权、presence、signaling 和 opaque Relay 的协调服务。
- **Device**：具有随机 deviceId 和本地 identity key 的 Host 或 Client。
- **Membership**：Server 根据相同账号归属自动派生的 Host/Client 授权边。
- **Connection**：一个已授权 Host/Client pair 的临时通信实例。
- **Control frame**：Server 可读的 WebSocket signaling/routing JSON。
- **Remote message**：安全通道内的 RPC/Event 业务消息，Server 不可读。
- **Secure channel**：Host 与 Client 之间基于 Noise 的端到端加密会话。

## 3. 分层

```text
HTTPS REST
  account login / Web-to-Browser authorization / device token / device metadata / TURN

WSS Control Channel
  hello / connect / signaling / secure handshake relay / opaque relay

Secure Channel
  Noise transport ciphertext

Remote Protocol
  RPC request / response / error / event

Harness Business Tunnel
  Typert Remote call / stream / events
```

业务层禁止直接调用 WebSocket、RTCPeerConnection 或 Server REST；必须通过 `RemoteTransport` 与 client/plugin core。

## 4. 编码与基础类型

### 4.1 JSON

REST、Control frame 和普通 Remote message 使用 UTF-8 JSON。工作区上传请求及只读分块响应可以按 §19 协商二进制编码，同样经过 Noise 加密。发送端禁止输出 `NaN`、`Infinity`、负零、稀疏数组或非 JSON 类型。

接收端必须：

- 拒绝无效 UTF-8/JSON。
- 拒绝重复安全关键字段的非规范解析结果。
- 对未识别的必需 enum 值 fail closed。
- 不把原始 parser 错误直接展示给用户。

共享 Control、Relay、普通 Remote JSON 和工作区二进制帧的 JSON 头均拒绝同一对象内的重复字段。上传请求和读取／下载响应只对头部执行 JSON 校验，头部之后的字节按原样传输。
自部署 Server 的 REST 入口执行相同检查。转义后相同的字段名也视为重复。
这些入口拒绝无效 UTF-8。REST 入口返回 `INVALID_MESSAGE`，不返回原始请求内容。

### 4.2 标识符

- `deviceId`：UUID 或 ULID 字符串。新实现应该生成 UUIDv7 或 ULID。
- 接收端必须接受已有 Client 生成的 UUIDv4 `deviceId`。
- `membershipId` 和 `connectionId` 由 Server 分配，作为不透明标识使用。Control 和 Remote envelope 的 `id` 是发送方生成的非空字符串。接收方按原值关联请求和响应，不能要求它们符合注册设备 ID 的格式。
- `sessionId`：Harness 原生 SessionId，不由 Server 改写。
- `requestId`：引用发起 RPC 的 Remote message `id`。
- 内层 `rpcId`：Harness rc.2 ApiProxy 原生 request/response correlation id，Plugin 不改写；alpha 的关联由官方 Gateway carrier 负责。

ID 只能用于定位，不能单独作为授权凭据。

### 4.3 时间

Control 和 Remote envelope 的 `timestamp` 为正整数，单位是 Unix epoch 毫秒。凭据、票据以各自的 `expiresAt` 或具名到期字段表示绝对时间。心跳间隔和租约长度（`heartbeatIntervalMs`、`leaseMs`）是毫秒时长，租约按本地单调时钟计时。

### 4.4 Binary/Base64URL

REST/Control JSON 中的 key、nonce、handshake 和 ciphertext 使用无 padding Base64URL。WebRTC DataChannel 可直接发送 binary Noise transport frame，不再 Base64 编码。

## 5. 版本规则

顶层协议版本字段为：

```json
{ "v": 1 }
```

规则：

- Major protocol 只有整数版本。
- 接收端不支持 `v` 时返回 `UNSUPPORTED_VERSION` 并关闭连接。
- v1 可以新增 optional 字段和 capability；不能改变现有字段语义或 enum 含义。
- 新增 RPC/Event 必须由 capability 宣告。
- 未协商的 method/event 不能发送。
- hello 的 `protocols` 是无重复版本集合。Server 选择双方支持的最高版本。
- 没有共同版本时，Server 返回 `UNSUPPORTED_VERSION` 并关闭连接。

## 6. REST 通用格式

成功响应直接返回 endpoint schema。失败响应统一为：

```json
{
  "error": {
    "code": "HOST_REGISTRATION_CODE_EXPIRED",
    "message": "The host registration code has expired.",
    "requestId": "01K...",
    "retryable": false,
    "details": {}
  }
}
```

`details` 可省略，只能包含不泄露 secret/内部栈的结构化信息。

分页响应：

```json
{
  "items": [],
  "nextCursor": null
}
```

## 7. Device Descriptor

```json
{
  "deviceId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  "name": "Workstation",
  "role": "host",
  "platform": "linux",
  "identityKey": "NYBy1jZYgNGu6jKa35EhODhR7SGijjt16WXQ0s0WYlQ",
  "clientVersion": "0.1.0"
}
```

规则：

- `role` 仅为 `host` 或 `client`。
- `deviceId` 必须是 ULID 或 UUID。新设备应该使用 UUIDv7 或 ULID。
- `name` 必须包含可见文本。UTF-8 编码后不得超过 128 字节。
- `platform` 必须匹配 `[a-z0-9][a-z0-9._-]*`。长度不得超过 64 字节。
- `identityKey` 是 Noise static X25519 public key。
- `identityKey` 必须是 32 字节公钥的规范无 padding Base64URL。编码长度必须是 43 个字符。
- `clientVersion` 和 `harnessVersion` 的 UTF-8 编码长度必须是 1 到 64 字节。
- Host 可在注册和 Control `hello` 时上报本机 Harness 发行版本，来源见 §10.3。
- Client descriptor 禁止携带 `harnessVersion`。
- `name` 是不可信显示字符串，限制长度并转义。
- Server 禁止接受同一 deviceId 替换为不同 identityKey。
- 注册请求的 descriptor 与外层 envelope 均拒绝未定义字段。设备发现和 presence 的响应还可带 下文 Attention Inbox 定义的可选 `attentionDigest`。

## 8. 设备注册与 Token

面向插件实现的端到端接入步骤、错误处理和本地存储要求另见
[Host 插件接入指南](plugin-integration.md)。

### 8.1 注册

`POST /api/v1/devices/register`

Host 和 Client 的首次账号归属必须携带由同一 Server 签发的站点账号 Bearer token；
同一安装的相反角色可按 §8.1.2 从已有 device credential 继承 owner。插件默认连接
`https://dsh.r2049.cn`，也可以由用户配置自定义 Server；登录、注册和 refresh 使用配置的账号 Server。支持分线路由时，Host 通过 `GET /api/v1/routing/host`、Client 通过 `GET /api/v1/routing/hosts/{hostId}` 查询该 Host 的 Gateway。Control WebSocket 和连接专属 TURN 请求走经校验的线路。配置的 Server 为 `lane=standard` 和 `lane=pro` 指定 `apiBaseUrl` 与 `deviceWsUrl`。仅普通线路可附带非空字符串 `gatewayId`，不依赖 ID 推导域名。跨站 API 必须是无路径、凭据、查询和片段的 HTTPS origin，控制端点必须是同主机、同端口的 WSS，路径严格为 `/ws/v1/connect`。旧版普通线路若未指定节点且省略 WebSocket 地址，仅在 API 地址缺省或与配置地址一致时沿用原 Server。拒绝其他不完整或不匹配的响应。仅用户已配置的 HTTP 站点可以继续使用原站点的 HTTP 和 WS。注册成功后，Server 为同一账号下的 Host 与 Client 自动
建立或恢复 membership。

请求：

```json
{
  "v": 1,
  "device": {
    "deviceId": "0198f7c0-1234-7abc-8def-0123456789ab",
    "name": "Chrome on Pixel",
    "role": "client",
    "platform": "web",
    "identityKey": "j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8",
    "clientVersion": "0.1.0"
  }
}
```

响应：

```json
{
  "accessToken": "fixture-access-token",
  "accessTokenExpiresAt": 1786000000000,
  "refreshToken": "fixture-refresh-token",
  "refreshTokenExpiresAt": 1789000000000
}
```

Access token 和 refresh token 的 UTF-8 编码长度必须是 16 到 8192 字节。
两个到期时间必须是正安全整数。

注册是账号授权的 bootstrap。Client 注册完成后可列出并连接同账号的 Host；不同
账号之间不建立 membership，也不能读取设备详情或 presence。

### 8.1.1 主机匹配码注册

除账号 Bearer token 外，Host 插件也可以使用账号网页生成的一次性主机匹配码。
该码只用于授权一个 Host 加入账号，不参与 Host/Client 连接。

账号生成匹配码：

```http
POST /api/v1/account/host-registration-codes
Authorization: Bearer <web-account-token>
```

响应：

```json
{ "registrationId": "01K...", "code": "ABCD-EFGH", "expiresAt": 1786000000000 }
```

插件注册 Host：

```http
POST /api/v1/devices/register-with-code
```

请求包含 `{ "v": 1, "code": "ABCD-EFGH", "device": <Host Device Descriptor> }`，
成功响应与 §8.1 相同。主机匹配码 10 分钟过期、单次消费、只允许 `role=host`，
Server 使用独立用途的 keyed hash 落库。

匹配码请求必须使用大写 `XXXX-XXXX` 格式。每个 `X` 只能是 ASCII 字母或数字。

### 8.1.2 自有设备角色切换

同一 Plugin 安装已持有有效 Host 或 Client device credential 时，可以用该设备 access
token 为本机注册相反角色，无需再次登录账号或输入主机匹配码：

```http
POST /api/v1/devices/register-owned-role
Authorization: Bearer <currentDeviceAccessToken>
```

请求 body 与 §8.1 相同，但 descriptor 必须使用新的 deviceId、独立 identity key 和与
当前设备相反的 role。Server 从当前设备继承 `owner_account`，拒绝无 owner、相同
deviceId 或相同 role，并为新角色签发独立 token pair、同步同账号 membership。
角色切换只复用账号归属，不得复用 Host/Client 私钥或 device token。

### 8.1.3 重新授权已有设备

长期离线的设备可能因 refresh token 过期而需要重新取得设备凭据，但已有配对客户端仍固定其
`identityKey`。此类恢复不得通过普通注册接口隐式创建新记录，而使用显式重新授权：

```http
POST /api/v1/devices/reauthorize
Authorization: Bearer <webAccountToken>
```

请求 body 与响应 schema 同 §8.1。Server 必须要求账号会话鉴权，并且仅当该 `deviceId`
已存在、未撤销且 `role` 与 `identityKey` 完全匹配时签发新的 token pair；成功时保留原设备身份
（客户端固定的公钥继续有效），清除该设备旧 token 并关闭其现有控制连接。续期只更新凭据，
不以请求中的设备描述覆盖 Server 已保存的名称、平台、版本和授权范围。

- 记录不存在：`404 DEVICE_NOT_FOUND`，不得创建新设备；
- 记录已撤销：`403 DEVICE_REVOKED`，不得清除撤销墓碑或更换密钥；
- `role` 或 `identityKey` 不匹配：`409 PEER_IDENTITY_MISMATCH`；
- 未使用账号会话：`401 ACCOUNT_AUTH_REQUIRED`。

该操作不得作为普通注册的替代：普通注册仍可按 §8.1 首次登记，重新授权仅面向已存在身份。
旧版 Server 不认识该路由时返回 `404 METHOD_NOT_FOUND`；Client 必须 fail-closed 并报告不支持，
不得回退到 `/api/v1/devices/register`，也不得在本地轮换 `deviceId` 或密钥。

### 8.2 Refresh

`POST /api/v1/auth/refresh`

```json
{
  "deviceId": "0198f7c0-1234-7abc-8def-0123456789ab",
  "refreshToken": "fixture-refresh-token"
}
```

Server 必须轮换 refresh token。完整多账号 Server 和开源自部署 Server 对未再次轮换、未撤销且未过期的直接后继 token 提供幂等恢复，不使用固定两分钟窗口；过时 token 被拒绝但不撤销当前有效凭据。恢复数据异常或数据库繁忙返回可重试 503。Client 必须原子替换本地 token；不能在日志或 URL 中传 token。

自部署 Server 用请求携带的旧 refresh bearer 作为 HMAC-SHA256 密钥，结合随机 nonce、deviceId 和用途域分离派生后继 pair；磁盘只保存 token 摘要、nonce 和原始过期时间，不保存明文 bearer。消耗旧 token、保存恢复元数据和后继记录必须一起提交，写入失败时旧 token 保持可用。重复请求返回原 pair，不延长 access 或 refresh 生命周期；若 access 已过期，Client 应保存恢复的 pair，再用其 refresh token 正常轮换。后继再次轮换后，不允许用更早的祖先 token 跨代恢复。升级前已消耗且没有恢复元数据的旧 token 无法恢复，返回 `AUTH_INVALID`，但不撤销现有有效凭据。部署旧版 Server 的行为可能仍是重用即撤销，升级 Plugin 不会改变 Server 策略。
HTTP `401/403` 的空响应、非 JSON 响应或不符合协议的错误体应保留凭据并退避重试，不单凭状态码判定设备授权失效。完整 Server 握手时的授权快照竞争使用 WebSocket `1013`（稍后重试），Client 保留凭据重连，不消耗授权刷新恢复次数。
成功响应必须使用 §8.1 的 token pair schema。请求和响应禁止包含未定义字段。

### 8.3 Remote Web 授权换取 Browser Launcher 凭证

Browser Launcher 不实现账号、密码或 OAuth 登录。用户已在 Remote Web 登录时，扩展从同源
页面临时读取当前 web token，并立即用它和本地产生的独立设备 identity 换取自己的 device
token pair：

```http
POST /api/v1/auth/browser-authorizations/exchange
Authorization: Bearer <web-token>
Content-Type: application/json
```

```json
{
  "v": 1,
  "device": {
    "deviceId": "0198f7c0-1234-7abc-8def-0123456789ab",
    "name": "Browser on macOS",
    "role": "client",
    "platform": "browser",
    "identityKey": "j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8",
    "clientVersion": "0.3.29"
  }
}
```

响应为 §8.1 的 device token pair，并额外返回非空 `account`。约束：

- `account` 的 UTF-8 编码长度必须是 1 到 254 字节。
- exchange 只接受有效的 `typ=web` Bearer，并且只能注册 `role=client, platform=browser`；设备
  descriptor、账号归属、membership 和 token 签发规则与 §8.1 相同。
- 扩展不得把 web token 写入 `chrome.storage`、日志、URL 或长期内存；exchange 完成后只保存
  自己的 Browser device credential。
- 浏览器扩展只负责 Host presence 展示和打开 Remote Web，不实现 Remote transport、ApiProxy
  或会话 UI。点击在线 Host 后直接打开同源 `/app/remote/{hostDeviceId}`，复用浏览器现有的 Web
  登录状态；任何 token 都不得进入 URL。

## 9. 账号授权协议

账号归属是访问边界。每次 Host 或 Client 注册时，Server 为该设备与同账号下所有
未撤销的异角色设备建立 membership；后注册的 Host 或 Client 必须得到相同结果。
已撤销授权边在同账号设备重新注册时恢复，因为账号状态是权威来源。

以下要求适用于普通账号连接。跨账号 Agent 分享由 §9.1 单独规定。

- Host 与 Client 的 `owner_account` 必须非空且完全一致。
- 普通账号注册不接受匿名 Client。独立扫码设备配对使用另一组受密钥证明保护的接口及显式关系，见[配对协议](device-pairing-v1.md)，不绕过本节连接授权。
- `GET /api/v1/device-directory` 返回完整的 `items`（含 Host 详情、公钥、在线状态与最后在线时间）和 `unavailableDeviceIds`（授权暂停，保留本地公钥但不可连接）。Client 继续核对本地公钥，仅在旧 Server 明确不支持该接口时回退至设备列表和逐台详情。目录请求失败时保留现有目录和信任记录。
- `GET /api/v1/devices` 只返回当前 Client 通过同账号授权边可访问的 Host。
  自部署 Server 一次返回全部可见 Host 和 `nextCursor: null`。对支持分页的 Server，新客户端使用 `?limit=50` 启用分页（1–100），后续传回不透明的 `cursor`，
  直到 `nextCursor=null`。只传 cursor 时 limit 默认 50。分页按不可变 deviceId
  升序使用 keyset 续读，每页重新过滤有效 membership 和未撤销 Host；不返回 identityKey。
  游标不是授权凭据，也不代表冻结快照：翻页间的新建/撤销会反映到后续查询；
  排在已读位置之前的新设备在下次刷新出现。格式错误游标返回 400 INVALID_MESSAGE，
  越界 limit / 过长游标返回 422。为兼容旧客户端，不传 limit/cursor 时仍返回完整列表。
  客户端必须读完所有页；每页完成授权/在线查询后再读取下一页，最多 8 路并发。
  老服务端忽略 limit 并返回完整列表时仍限制并发，错误或取消不能被当成成功的部分列表。
- 设备详情、presence、TURN 和连接请求继续校验 membership，防止 IDOR。
- Server 发出 `connect.incoming` 前再次校验双方账号一致，历史跨账号授权边无效。
- Host 只接受 `authorization: "account"` 的连接事件，并使用自己的 device token
  调用 `GET /api/v1/devices/{clientDeviceId}`；Host 校验详情中的 membership、Client 角色，以及设备 ID 和公钥与事件的一致性，再按 §11 的本机信任规则绑定该连接。
- 注销账号会清除 Client 设备 token；重新登录同账号可重新注册设备并恢复访问。

### 9.1 跨账号 Agent 分享（可选）

仅支持多账号且实现 `agent-share-v1` 的 Server 提供此功能。自部署单账号 Server 保持原有边界。授权只绑定分享账号的一台 Host 和另一个账号的一台 Client，不创建 membership，不开放普通设备详情、presence 或工作区。双方以各自的设备 bearer 调用以下接口，时间为 Unix 毫秒。

| HTTP | 请求 | 成功响应 |
| --- | --- | --- |
| POST `/api/v1/agent-shares/invites` | `{hostDeviceId}` | `{code,expiresAt}`，不透明一次性码有效 10 分钟 |
| POST `/api/v1/agent-shares/invites/accept` | `{code,clientDeviceId}` | Grant |
| GET `/api/v1/agent-shares/received`、`/created` | 接收方、分享方分别查询 | `{items: Grant[]}`，仅有效授权 |
| DELETE `/api/v1/agent-shares/{grantId}` | 仅分享者在 Server 管理页使用 Web token | `{ok:true}` |

Grant 包含 `grantId, hostDeviceId, hostName, hostIdentityKey, clientDeviceId, clientName, createdAt, expiresAt`，默认有效 30 天。接受时 Server 原子校验并消耗邀请码，按分享账号所有 Host 合计有效授权，普通账号最多 5 个、有效会员最多 20 个。过期、撤销释放名额，降级保留已有授权。超限返回 `AGENT_SHARE_LIMIT`。两种 POST 均不可自动重试，邀请码不得写入 URL、日志或持久缓存。

Client 只使用匹配本机 Client ID 的有效 Grant，通过 `GET /api/v1/routing/hosts/{hostDeviceId}?grantId={grantId}` 发现网关。双方在 hello 中声明 `agent-share-v1`。分享 Client 在 `hello.payload.share` 发送 `{grantId,hostDeviceId}`，网关使用已认证的 Client 身份校验并绑定该授权。Pro 仍校验 Host 会员资格，分享接收方无需会员。普通连接省略 share。分享会话禁止恢复票据，禁止换目标或去掉授权。Client 在 §11 的 `connect.request.payload` 增加非空 `grantId`。网关校验授权、设备、账号和能力，失败拒绝连接。禁止去掉 grantId 重试。网关在 `connect.incoming.payload` 中给出 `authorization: "agent-share"`、`grantId`、`scope: "dsh-agent-share/sshDevice"`、`leaseExpiresAt` 和原有连接、Client ID、公钥、传输字段。未知授权、错误范围、缺字段、恢复票据均拒绝。

Host 仅在该 connectionId 内使用网关提供的 Client 公钥，Client 以 Grant 的 hostIdentityKey 验证 Host。两端按原 Noise IK 握手，不把对端加入普通 trusted peers。所有数据通道均只接受 `plugin.stream`，open 必须指定本机 Host、包 `dsh-agent-share` 和端点 `dsh-agent-share/sshDevice`，并满足本地插件授权。后续 data、ack、close 限本连接流，出站限对应响应和 `plugin.stream.frame`。禁止普通广播、能力探测及其他业务 RPC。

网关持续重验，向 Host 发送 `agent-share.lease`，载荷为 `{connectionId,grantId,leaseExpiresAt}`。仅匹配的未到期连接可续租，网关约每 60 秒续租，单次最长 180 秒，且不超过授权到期时间。Host 同时检查网关帧时间、绝对到期时间和本地单调时钟。普通同账号连接的恢复租约及心跳不变。控制连接断开、租期届满或收到指向该连接的 `error`（`AGENT_SHARE_REVOKED`、`retryable:false`）立即关闭流和底层传输。禁止恢复票据、离线保活和重放，新连接必须重新授权，失效授权返回 `AGENT_SHARE_FORBIDDEN`。

分享专用 Client 正常关闭 WebSocket 时使用 1000，包括主动取消尚未完成协商的并行备用连接。网关记录 `CONNECTION_CLOSED`，向协商了 `agent-share.close.v1` 的 Host 发送 `agent-share.closed`，载荷为 `{connectionId}`。Host 只释放对应分享隧道，保持控制连接和分享授权。旧 Host 继续通过原有错误帧释放隧道。网关在 5 秒内丢弃原 Host 控制连接发给原 Client 的同一连接的迟到连接应答、信令应答、ICE、握手、Relay 和传输选择帧。已建立的分享直连正常退出时，Client 先结束应用收发和控制连接，等待 Host 关闭 RTC，1 秒后仍未关闭则本地释放。协商此能力后，分享数据通道先关闭时 Host 最多等 1 秒接收网关通知。超时按断线处理，显式 RTC 错误和授权撤销立即处理。

## 10. Control Channel

### 10.1 WebSocket

URL：`wss://<REMOTE_PUBLIC_URL>/ws/v1/connect`

连接后必须在 Server 的握手时限内发送 `hello`。自部署 Server 默认 5 秒，可配置为 1–60 秒。在 `hello.ack` 前，除 hello 外的 frame 均拒绝。

### 10.2 Control frame envelope

```json
{
  "v": 1,
  "id": "01K...",
  "type": "ping",
  "timestamp": 1786000000000,
  "payload": { "nonce": "example-heartbeat" }
}
```

Control frame 是 Server 可读 JSON，不得放置 Remote 业务明文。
Control frame 必须使用 WebSocket text message。接收端必须拒绝 binary message。

非 Relay Control frame 的 UTF-8 JSON 上限为 64 KiB。
Relay Control frame 的 UTF-8 JSON 上限为 1 MiB。

### 10.3 Hello

```json
{
  "v": 1,
  "id": "01KMSG...",
  "type": "hello",
  "timestamp": 1786000000000,
  "payload": {
    "role": "host",
    "deviceId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "accessToken": "fixture-access-token",
    "protocols": [1],
    "clientVersion": "0.2.9",
    "harnessVersion": "0.1.0-rc.8",
    "capabilities": ["transport.p2p", "transport.turn", "transport.relay"]
  }
}
```

`clientVersion` 是插件/Client 软件的版本，与 Device Descriptor §7 的 `clientVersion` 同源，用于
Server 展示设备版本和诊断；与 `hello.ack` 的 `serverVersion` 对称。插件建立连接时必须上报自己的
版本；对 Server 而言这是 v1 新增的 optional 字段，不能因为缺失或未知版本而拒绝连接。

`protocols` 必须包含 1–16 个互不重复的非负安全整数。当前实现只支持 v1。
`capabilities` 允许空数组，最多 128 个互不重复的非空字符串。恢复已有租约的 Host 可附带 `recoveryTickets`，最多 64 张，每张 1–4096 个字符。接收端必须忽略未知 capability。
发送端只能使用双方都支持的 capability。

Host 首先采用有效的 `DSH_REMOTE_HARNESS_VERSION` 覆盖值，否则从运行中 Host 的安装位置开始查找发行清单。同一位置优先读取 `@deepseek-ai/dsh`，其次读取 `@deepseek-ai/dsh-app-boot`。Host 注册 descriptor
在可用时携带该值，首次 `hello` 也会再次上报以刷新设备记录。字段同样可选：插件不发送时
Server 必须保留已有值，不能清空或拒绝连接；Client 不发送该字段。

ack：

```json
{
  "v": 1,
  "id": "01K...",
  "type": "hello.ack",
  "timestamp": 1786000000000,
  "payload": {
    "protocol": 1,
    "serverVersion": "0.1.0",
    "connectionSessionId": "01KWS...",
    "heartbeatIntervalMs": 25000,
    "maxControlFrameBytes": 65536,
    "maxRelayFrameBytes": 1048576,
    "capabilities": ["transport.relay", "transport.p2p"],
    "webrtcEnabled": true,
    "webrtcFallbackTimeoutMs": 12000
  }
}
```

WebSocket 关闭后 access token 不能通过 URL/query 泄露。Server 日志必须过滤 hello payload 中的 token。

`hello.ack.capabilities` 是 Client hello 与 Server 支持能力的交集，不是 Server 的完整能力列表。
Server 不能返回 Client 未宣告的 capability。Client 后续只能使用该集合中的能力。
该字段可省略。缺失时按旧 Server 仅选择 `transport.relay` 处理；若本端 hello 未声明 Relay，共享协商器拒绝该选择。

`maxControlFrameBytes` 和 `maxRelayFrameBytes` 可以声明更小的上限。
双方必须对后续收发 frame 使用该上限。大于 v1 默认值的声明必须拒绝。
`heartbeatIntervalMs` 必须是正安全整数。

`webrtcEnabled` 是可选实现扩展。值为 `false` 时，Client 只能使用 Relay。
字段缺失时，Client 可以协商 WebRTC。Client 仍必须遵守 `hello.ack.capabilities`。

支持 LAN 快连的 Host 和本次希望探测的 Client 可在 `hello` 中声明 `transport.lan.fast.v1`。
网关仅在启用 WebRTC、双方均已协商该能力及 `transport.lan`、本次偏好包含 `lan` 时，才可为同一连接在发给 Host 的 `connect.incoming` 和发给 Client 的 `connect.accepted` 中同时添加 `fastLan: true`。
Host 回复的 `connect.accepted` 不得自行指定该字段。缺省走普通协商。无法确认两端能力的跨网关连接也走普通协商。

选中快连后，双方使用空 ICE 服务器列表，跳过下述预取。Client 给这次 WebRTC 探测最多 800 ms，仅接受 LAN。
探测未命中且尚未选路时，Client 关闭本次连接，使用新控制连接和新 `connectionId` 恢复一次普通协商，不再声明快连能力。
每条连接仍只允许一次 Offer。取消、控制面失败和身份验证失败不触发此回退。业务仍须等待 Noise IK 完成。

支持 WebRTC 的 Host 可在 `hello` 中声明 `transport.ice.prefetch.v1`。只有当 ICE 配置与请求先后无关时，网关才可在 `hello.ack` 中选中它。
动态 TURN 节点按连接的 Client 网络和现有连接授权等级选择，凭据仍由各设备分别鉴权获取。
Host 完成身份校验并发送 `connect.accepted` 后可按 `connectionId` 预取 ICE。未协商时仍等待 Offer。
此能力不改变信令格式、Offer 次数、选路或 Noise 顺序。

`webrtcFallbackTimeoutMs` 是可选实现扩展。它必须是正安全整数。
字段缺失时，Client 使用本地超时。字段存在时，Client 使用 Server 与本地值中的较大值。
Host 的 WebRTC responder 同样取 Server 与本地等待时间中的较大值，避免在 Client 仍在协商时提前结束。

连接启动的超时按阶段独立计算：Control 授权等待在合法 `connect.accepted` 后结束，
不覆盖之后的 ICE 配置获取、WebRTC 协商或 Noise 握手。ICE 配置获取必须有界；
WebRTC 使用上述协商超时，失败时按已协商的 transport 能力回退。选定传输后才开始
Noise 握手计时，认证完成前禁止发送业务消息。取消或断线必须终止当前启动过程，
不得由迟到的凭据、信令或握手恢复已结束的连接。该拆分不增加 frame、字段或 capability。

## 11. 建立 Host/Client Connection

Client control frame：

```json
{
  "v": 1,
  "id": "01K...",
  "type": "connect.request",
  "timestamp": 1786000000000,
  "payload": {
    "hostDeviceId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "preferredTransports": ["lan", "p2p", "turn", "relay"]
  }
}
```

Server 校验 membership、双方账号归属一致且 Host online 后创建 `connectionId`，向 Host 发送：

```json
{
  "v": 1,
  "id": "01K...",
  "type": "connect.incoming",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "01KCONN...",
    "clientDeviceId": "0198f7c0-1234-7abc-8def-0123456789ab",
    "clientIdentityKey": "j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8",
    "authorization": "account",
    "preferredTransports": ["lan", "p2p", "turn", "relay"],
    "maxUploadBytes": 104857600,
    "relayEndpoint": "wss://relay.example/ws",
    "relayTicket": "dshrt.<payload>.<signature>",
    "relayNodeId": "relay-bj-1",
    "relayEpoch": 7
  }
}
```

`maxUploadBytes` 是可选实现扩展：正安全整数，最大 1 GiB。Server 配置了 TURN/Relay
文件传输上限时在 `connect.incoming` 中下发；Host 必须把生效值（不超过 1 GiB）以
`workspace.upload.relay.max.<bytes>.v1` 能力声明给当前 Client，并在上传 open、chunk、
commit 以及下载/读取额度检查中重新校验。缺少该字段时保持原有的
`memberUploadExpiresAt` / 默认分档。LAN/P2P 流量不经过 Server，仍按插件的 1 GiB 上限处理。

当双方声明 `transport.relay.attach` 且 Server 选择独立 Relay 时，`connect.accepted` 同样
携带 `relayEndpoint`、节点绑定的短期 `relayTicket`、`relayNodeId` 和 `relayEpoch`。Host 和
Client 必须分别使用自己收到的 ticket 连接该 endpoint；ticket 不能发送到 Control WebSocket
或复用到另一条 connection。缺少这些字段时，双方继续使用旧的 Control WebSocket Relay 兼容路径。

当 Host、Client 和实时 Relay 节点同时声明 `transport.relay.resume.v1` 时，Server 还可以
附带可选的 `relayRecoveryTicket`。该票据绑定 connection、双方身份、Relay 节点和 epoch，
只用于 Server 重启后的双端 control lease 恢复，不能用于重新附着 Relay data socket。
旧版本会忽略该字段；任一参与方未声明能力时，Server 不会下发或接受该恢复票据。

WebRTC DataChannel 建立后，Initiator 必须先发送 `transport.selected`，再开始 Noise
握手。Host 必须按同一 Control WebSocket 上的消息顺序，在创建 authenticated channel 前应用该
选择；不得忽略该帧并仅依赖本机异步 RTC ready 回调，否则两端可能分别把同一条 Noise channel
绑定到 WebRTC 与 Relay。Noise channel 建立后，迟到或冲突的 `transport.selected` 不得切换
已有连接的数据面。Server 必须按 `connectionId` 保持 `transport.selected` 与
`secure.handshake` 的转发顺序；Host 仍必须容忍二者被乱序交付，在 transport 尚为
`negotiating` 时暂存握手，而不能自行猜测为 Relay。

`transport.selected.payload.transport` 的允许值为 `lan | p2p | turn | relay`。`lan` 是一等
线协议值，双方声明 `transport.lan` capability 时必须端到端保留；Server 仅可为未声明该
capability、仍只接受 `p2p | turn | relay` 的旧 RC2 Host 将 `lan` 兼容降级为 `p2p`。

Initiator 的 `transport.selected` 可携带可选 `turnNode`（实际使用的 TURN relay 主机名，
最长 253 字符，仅诊断用途），Server 转发时必须端到端保留，不得剥除。

Responder 在自己的数据通道打开后也会上报一条 `transport.selected` 作为数据面通知。该上报
以 Responder 本机的 ICE 路径为准，可能不在该链路协商出的传输集合内（例如链路只协商了
`turn | relay`，而两端实际走 LAN）；Server 必须接受来自链路任一端的该帧，对不在协商集合内
的上报按通知忽略，不得据此关闭连接或丢弃链路。Initiator（Client）的选择仍是绑定的权威
来源，不在协商集合内时按协议拒绝。

除 §9.1 的受限连接外，Host 必须要求 `authorization` 为 `account`，校验 identityKey 格式，并通过受 membership
保护的设备详情接口确认 Client descriptor。同一设备与本机固定的公钥不符时默认拒绝。仅当 Host 管理员显式启用 `rotatePinnedPeerKey`、新公钥与受保护的设备详情一致、且 membership 与旧记录相同时，才可在新连接认证前更新本机记录。
验证通过后写入/更新本机 pinned peer，并把该 key 与 `connectionId` 绑定，才可返回
`connect.accepted`。安全握手期间不允许替换远端 key。Host 拒绝待处理请求时发送 `connect.rejected`，携带原 `connectionId`，可附 `code` 和 `message`。自部署 Server 只接受该连接的 Host 作此响应，转发给发起方并删除待处理连接。

同一 Host 必须允许不同 `clientDeviceId` 各自建立并保持独立的 active connection，例如手机
Web 与电脑 Web 可同时连接。RPC pending 数、stream namespace、stream 上限与断开清理均按
`connectionId` 隔离。仅同一个 `clientDeviceId` 的新连接替换该设备的旧连接，不得关闭其他
Client 的 connection 或原生流。

Server 使用现有 `error` control frame 的可选 `payload.connectionId` 通知单条逻辑连接
断开。字段存在时 Host 只关闭该 connection 的 Noise/RTC、RPC router 和 stream，不得把错误
提升为整个 Control WebSocket 的终止状态；字段不存在时保持原有 Control/操作级错误语义。
这是兼容扩展，旧插件可以忽略未知字段。Server 对 `hello.clientVersion < 0.2.13`、缺失或
无效版本保持 last-client-wins，避免把多个 Client fan-in 到旧插件的单例连接状态。

## 12. Secure Channel

### 12.1 算法

账号授权连接使用成熟 Noise 实现：

```text
Noise_IK_25519_ChaChaPoly_SHA256
```

- Initiator：Client。
- Responder：Host。
- 双方 static X25519 key 来自账号授权的设备注册与 `connect.incoming` 事件。
- Prologue 绑定：`DSH-REMOTE`, protocol v1, connectionId, Host deviceId, Client deviceId。
- 禁止自行实现 Noise state machine 或修改算法组合。

Client 从同账号设备详情获取 Host identity key；Host 将账号授权的连接事件与同一设备
详情交叉校验后获取 Client identity key。双方必须把这些 key 固定到本机 trust store，
并绑定到 Noise 握手和 connectionId。

### 12.2 Handshake relay

Noise handshake bytes 通过 Control frame 转发：

```json
{
  "v": 1,
  "id": "01K...",
  "type": "secure.handshake",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "noise-vector-connection",
    "targetDeviceId": "noise-vector-host",
    "step": 1,
    "data": "eaYx7t4b-cmPEgMs3q3Q56B5OY_HhriMyEbsia-FpRp-kjJIiJmQmwjR-nKoDj1SL3vwITlzJcTi-x6Vk919oaRIWCFMjsMQmpXAzkidWgV1MTVaK2PLopKyb8sR-tY1Foz-zbR5aoVUwtc"
  }
}
```

Server 校验帧大小、连接归属、目标设备与握手顺序。`connect.accepted` 后由 Client 向 Host 发送 `step: 1`，随后由 Host 向 Client 发送 `step: 2`。自部署 Server 拒绝方向或阶段错误的握手，只在第二步后转发该连接的 Relay 密文。`data` 必须是规范的无 padding Base64URL。Noise 内容及对端身份由两个端点验证。

### 12.3 Transport frames

Noise handshake 完成后，Remote message 的编码字节作为 Noise transport plaintext。独立 Relay 时
Noise ciphertext 放入 data WebSocket 的 `relay` frame；没有 attach 能力的旧客户端继续放入
`relay` control frame；WebRTC 时直接发送 binary ciphertext。

Noise transport 单消息最大为 65,535 bytes（包含 AEAD tag）。编码后的 Remote message
超过 48 KiB 时，发送方必须先切成 DSH secure fragments，再逐片 Noise 加密。fragment
使用 binary plaintext：`DSHF` magic、1-byte version、32-bit messageId、16-bit index、
16-bit total、32-bit totalBytes 和最多 48 KiB payload。接收方只在同一 authenticated
channel 内按 messageId 重组，默认最多接受 4 MiB 的完整消息和 8 个并行重组；重复、乱序、
长度不一致或超限必须关闭 secure channel。不超过 48 KiB 的消息按原编码直接加密，普通消息使用 JSON，协商的工作区二进制消息保留其二进制头与负载。

新版 Web、桌面和 Android/iOS Client 在加密的 `harness.transport.describe` 中读到
`remote.secure.16m.v1` 后可发送
`remote.secure.negotiate { maxMessageBytes: 16777216 }`。支持的 Host 返回相同字段，Client
收到确认后将该连接的收发上限提高到 16 MiB。旧 Host 返回 `METHOD_NOT_FOUND` 或
`FEATURE_NOT_SUPPORTED` 时继续使用 4 MiB。协商对 LAN、P2P、TURN 和 Relay 一致，重连
重新协商。分片格式和 48 KiB 负载不变，接收端按声明长度将并行重组总预算限制在 32 MiB。
Relay 上 Host 按连接对编码后的帧限速，突发额度 384 KiB，持续约 1 MiB/s。排队的小响应（不超过 32 KiB）和事件优先于大响应，有大响应等待时最多连续发送 8 条高优先级消息。单条消息的分片不交错。Client 对超过 4 MiB 的完整消息按约 1 MiB/s 平滑发送。

ACP `workspaceFiles/*` 只读调用收到 `RESPONSE_TOO_LARGE` 时可通过 ACP transfer 路径
重试一次。终端写入等有副作用的调用保留原错误。

每方向维护独立 nonce/counter。重复、过旧、认证失败、超限或连接不匹配 frame 必须关闭 secure channel。新业务连接重新执行 Noise 握手。长期连接的 rekey 阈值和最大生命周期仍待定义，见 [TODO](TODO.md)。

`packages/protocol/fixtures/crypto/v1/noise-ik.json` 固定双方 static key、ephemeral private key、prologue、握手消息、
传输密文和 counter。其他实现必须产生相同的无填充 base64url 输出。
这些输出是 protocol v1 的 compatibility baseline。实现或依赖升级不得直接重写该向量。
有意改变 wire output 时必须发布新协议版本和新向量。

TLS/WSS 保护到 Server 的链路，但不能替代本节 E2EE。

## 13. Relay frame

```json
{
  "v": 1,
  "id": "01K...",
  "type": "relay",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "noise-vector-connection",
    "targetDeviceId": "noise-vector-host",
    "counter": 0,
    "ciphertext": "sG_tz-hUa8eiulwCZPVQoe-Pg0FsJ-AN7VvOtq724CfMNw"
  }
}
```

`counter` 必须是 `0..Number.MAX_SAFE_INTEGER` 范围内的整数。自部署 Server 按连接和发送设备分别记录最近一次转发的 counter，只接受严格递增的值，允许有间隔。Noise frame 内部状态才是认证依据。
`ciphertext` 必须是规范的无 padding Base64URL。

Server 禁止解密、解析、缓存到数据库或记录 `ciphertext`。

独立 Relay data WebSocket 使用同样的 v1 envelope，但连接建立后的第一帧必须是：

```json
{
  "v": 1,
  "id": "01K...",
  "type": "relay.attach",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "01KCONN...",
    "deviceId": "01KDEVICE...",
    "peerDeviceId": "01KPEER...",
    "ticket": "dshrt.<payload>.<signature>"
  }
}
```

Relay node 验证 ticket 的签名、`aud`、`nodeId`、`connectionId`、设备对、`epoch` 和有效期，
并确保每个设备端在同一 connection 只有一个 active attach。成功后返回 `relay.ready`；之后
只接受目标匹配的 `relay` frame 和心跳。任一端断开时，另一端收到 `relay.detach`，必须关闭
当前 Noise connection 并重新建立完整的 connection，不能继续复用旧的 Noise 状态。

## 14. WebRTC Signaling

### Offer

```json
{
  "v": 1,
  "id": "01K...",
  "type": "signal.offer",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "01KCONN...",
    "targetDeviceId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "sdp": "..."
  }
}
```

### Answer

`type: signal.answer`，payload 同上并携带 answer SDP。

### ICE

```json
{
  "v": 1,
  "id": "01K...",
  "type": "signal.ice",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "01KCONN...",
    "targetDeviceId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "candidate": {
      "candidate": "...",
      "sdpMid": "0",
      "sdpMLineIndex": 0
    }
  }
}
```

连接两端以设备凭据调用 `GET /api/v1/turn/credentials?connection_id={connectionId}`，读取 `{ iceServers: [...] }`。每项的 `urls` 可为字符串或字符串数组，TURN 项还可包含 `username` 和 `credential`。自部署 Server 要求请求方属于该连接、两端在线且连接已被接受。已建链后的查询还要求该连接协商过 WebRTC，用于带内升级。

自部署 Server 在建链期间仅从 Client 转发 offer、从 Host 转发 answer，双方合计最多 256 个 ICE 候选；建链后的迟到信令以及仅协商 Relay 的连接上的信令均忽略。

DataChannel 名称：`dsh`，`ordered: true`。即使 WebRTC 已加密，Remote message 仍通过 Noise secure channel，保持 Relay/P2P 相同的应用安全边界。

连接降级顺序：LAN -> P2P -> TURN -> Relay。WebRTC 候选使用 RFC 1918、链路本地或回环地址时
可记录为 LAN；Tailscale `fd7a:115c:a1e0::/48`、`100.64.0.0/10` 等 overlay/CGNAT 地址即使
以 `host` candidate 出现也必须记录为 P2P。切换 transport 不改变 secure channel peer
identity；必要时重建 Noise connection 并执行 event resync。

## 15. Remote Message Envelope

以下消息仅存在于 secure channel plaintext 中：

```json
{
  "v": 1,
  "id": "01KMSG...",
  "type": "rpc.request",
  "timestamp": 1786000000000,
  "payload": { "method": "harness.transport.describe", "params": {} }
}
```

`type` v1 枚举：

- `rpc.request`
- `rpc.response`
- `rpc.error`
- `event`

Control 类型（包括心跳 `ping` / `pong`、hello、signaling、relay）禁止出现在 secure channel 业务层。

## 16. RPC

Plugin Host 的 Harness 业务路由只接受 capability 对应的官方 Typert Remote tunnel。已移除的历史 rc.2 路由包括：`harness.api.call`、
`harness.api.transfer.open`、`harness.api.transfer.chunk`、`harness.api.transfer.commit`、
`harness.api.transfer.read`、`harness.api.transfer.close`、`harness.api.respond`、
`harness.api.stream.open`、`harness.api.stream.close`。当前 Host 仅使用：
`harness.remote.call`、`harness.remote.transfer.open`、`harness.remote.transfer.chunk`、
`harness.remote.transfer.commit`、`harness.remote.transfer.read`、`harness.remote.transfer.close`、
`harness.remote.stream.open`、`harness.remote.stream.close`。Client 通过只读的
`harness.transport.describe` 探测能力。未实现该方法的旧 Host 返回 `METHOD_NOT_FOUND`。
可选 Codex 领域仍属于同一个 Remote Plugin，
但在线上仍使用独立的 `codex.appserver.v1` / `codex.appserver.transfer.v1` capability、
`codex.app.*` RPC 和 event namespace；只有认证 Client Plugin 内的临时展示 target 可以把它包装成
原生 Harness Session carrier，Android Client 则只能在本机内存中投影到已有移动端状态。Host、Server
与 Android 都不得伪造或持久化第二份 Harness/CodeX Session。
跨机器会话导入的受限写入见[跨机器会话传输](#跨机器会话传输)。

工作区根目录写入只通过独立 `workspace.upload.v1` 的四个固定 RPC，
不得将其加入 Harness / CodeX / ACP 的任意方法透传。参见 [Workspace upload](#workspace-upload)。
旧 `system.info`、`workspace.get`、`sessions.*`、`session.send`、
`permissions.respond`、`connection.ping` 与 `sync.from` 已退出 Plugin 协议，Host 必须返回
`METHOD_NOT_FOUND`。Android 旧原型不是兼容目标。

Host 本地显式启用 [DSH Go 蜂巢](design/plugin/functional-design.md#dsh-go-蜂巢实验性) 时，已有的
`harness.remote.call` 和 `harness.remote.stream.open` 分别接受兼容端点 `agentBackends/call` 和
`agentBackends/watch`。两者使用 `payload.args.request`，由当前连接的兼容层校验，禁转发到任意 Gateway 方法。
调用结果的业务值为 `{ok:true,result}` 或 `{ok:false,error}`。订阅传 `{node}`，首项 `{v:1,node}`，
后续项 `{frames}`。客户端经 `op:frames` 发送节点声明、订阅控制和订阅数据。
DSH Go 的 `sessions` 操作以 Unix 毫秒返回 Codex 会话的 `updatedAt`。转换仅在 Go 兼容层执行，原生 `thread/list` 保留上游时间单位。
Go 使用 `codex/<threadId>`、`claude/<sessionId>` 或 `acp:<backend>/<sessionId>` 作为会话键。ACP 列表沿用网关的毫秒时间戳。恢复前由网关校验后端、会话及工作区，使用原生 `session/load`，失败时不新建会话。每次重新打开都有独立的 `instanceId` 和订阅地址。`attach` 在当前连接找不到会话时返回 `not-live`，客户端可以调用只读的 `preview` 或发送 `open` 并指定 `target.kind=resume`。预览和恢复都通过当前连接的 `dsh/sessionHistory` 校验访问权限并读取近期文本。预览返回 `{events,hasEarlier}`，恢复时先将历史事件写入连接内的订阅流，不重发消息、工具调用或审批。
`list` 可为已就绪的 ACP 后端附带 `version`（取自本机 CLI 的 `--version` 输出并按后端缓存；探测失败时省略）。ACP 会话的 `open`/`attach` 回执与 `capabilities {key, refreshModels?}` 直接返回适配器实际能力：适配器报告模型时包含 `models`（`{current?,options:[{id,label,group?,groupName?,efforts:[{id,label}]}]}`）与 `effort`（`{current,levels}`）；有模型但无推理强度时 `effort` 为 `{current:null,levels:[]}`，没有模型时不提供 `models`/`effort`；模式选项为空时不提供 `modes`。`model-menu {backend, discover?, refresh?, lang?}` 返回该后端最近一次会话得到的选项（`models.options`、`effort.levels` 及已有的 `modes.options`，没有会话时返回 `{}`），不新建会话、不探测后端。`model {key,model}` 通过原生 `dsh/selectModel` 切换模型并返回 `{kind:"switched",models?,effort?}`；`effort {key,effort}` 为当前模型设置推理强度，`null` 不操作。运行中或未在目录中的目标返回错误，不使用调用方提供的模型或强度值直接调用上游。
Go 只读跟随 Codex 正在生成的回复时，`cancel` 仍返回 `outcome: "unknown"`，可附带 `error: {code: "read-only", message}`，提示用户在发起本轮的客户端停止。只读连接不会发送中断，也不能据此推断本轮已结束。目标过期或没有活动轮次时不附带此提示。
审批请求 `permission` 使用 `{key,requestId,decision}`。单次决定的 `kind` 为 `allow-once` 或 `reject`，可选的 `optionId` 必须匹配当前请求提供的同名选项。拒绝时可带 `message`。
蜂巢的 `ask-answer {key,ask,option,text?}` 与聊天卡片共享同一待审批项。两者只有一次响应机会，客户端不能指定上游选项 ID。拒绝说明不转交后端。
本机 ACP 的 `open`、`mode`、`room-open.modes` 和 `room-seat-mode` 可显式选择 `bypassPermissions`。该模式仅在当前连接的指定会话生效，允许在运行中启用或撤回。
会话能力和蜂巢索引用 `syntheticBypass` 标记，`mode.changed` 和 `mode` 回执用 `synthetic` 标记。插件对当前及后续可识别的普通工具请求逐条选择唯一的 `allow_once`，排除计划与问答。对已自动批准的请求再次选择单次允许只返回 `{already:"allowed"}`，不重发审批。
本机 DSH 也支持 `bypassPermissions`。仅在蜂巢请求 ID 与本轮用户消息匹配且 `approval/asked` 与当前连接的 `approval/request` 对应同一工具及调用 ID 时，插件才通过 `$events/result` 单次答复 `allowed-once`。用户问答和其他调用者的请求保持原样。
本机 Codex 支持 `auto` 和 `full-access`。建群时若明确选择完全访问，`thread/start` 必须同时确认关闭沙箱及免审批，否则不发送开场消息。席位切换也需要 Codex 确认。
建群请求 `room-open` 的 `agents` 和可选的 `first` 各限 1 至 16 项，`modes` 按所选成员的完整地址指定初始权限。
`room-open` 也可用 `members`（1 至 16 项，与 `agents` 二选一）逐席位声明 `{agent,mode?,cwd?,first?}`，并可按 DSH Go 的结构化成员字段携带 `name`、`model`、`effort`、`session`；本机按 `agent`、`mode`、`cwd`、`first` 建席，其余四个字段当前接受但不应用。`members[].mode` 优先于 `modes`，`members[].cwd` 优先于 `cwd`（外部成员优先于 `folders[host]`），`members[].first` 优先于 `first` 地址表。
仅群主连接可通过 `room-seat-mode {room,seat,mode}` 修改本机成员权限，切换原生模式须等待成员空闲。群记录用 `seat.mode` 表示初始模式，
用 `seatMode {seat,mode}` 通知已生效的切换。外部成员限默认模式，不能通过群记录发起切换。
未指定 `first` 且未开启 `each` 时，只有第一个席位开场。显式指定地址会选中所有同地址席位；`members[].first` 按席位选中。开场分派后返回 `{room}`，个别发送失败通过群记录 `trouble` 报告，不自动重发。
`room-stop {room}` 暂停，`room-delete {room}` 释放当前连接的群成员，群记录和索引发布 `deleted: true`。删除标记仅在当前连接内有界保留，不删除后端会话历史。
`room-seat-remove {room,seat}` 和 `room-seat-rebind {room,seat,agent?,session?,cwd?,mode?}` 分别发布 `seatRemove` 和 `seatRebind`。重绑本机席位时须空闲，指定的历史会话键必须匹配目标后端且未在本连接打开。外部成员不接受会话键或提权。
同一会话的自动审批串行提交，每次仅允许一次，撤销或失败后停止后续自动审批，不重试结果未知的决定。
跨设备时，已启用蜂巢的 Host 信任已认证手机转发的群记录。邻居身份由手机转述，不单独证明下游设备身份。仅当唯一邻居的 `hive` 群目录同时包含该邻居和本机时，访客订阅其 `t/<room>`。直连节点的节点卡不列出自身，因此也订阅直连节点的 `hive`，首次答复为 `null` 时本连接不再重试。按群绑定来源并校验记录的 `at`、`id` 和递增时钟。重读旧流不会重新派发。
群主的 `open` 和指向本机的 `seat` 或 `seatRebind` 建立访客席位。`by=you` 的非开场、非任务回复文字按 `to` 点名，空数组表示群发。`add` 和版本匹配的 `change` 用于手动派单。群记录不能触发权限切换、代答审批或恢复已有会话。工作区只从本机后端目录中选取。
群主只接收对应成员的回复、错误和匹配当前分派版本的任务结果或进度，按记录 ID 去重。
流关闭后原节点的读者失效。混合读写端点不自动重试。未启用时两个端点均拒绝。外层 RPC 和加密协议不变。

Harness Remote 固定白名单允许官方 CoT 翻译插件的 `cotTranslation/limits` 与
`cotTranslation/translate` unary 调用；不开放该命名空间的其他方法或 stream。
Host 必须启用对应官方插件，原生 Gateway 的不可用或翻译失败结果原样返回。

Harness Remote 固定白名单允许官方语音输入插件的 `speech/catalog`、`speech/transcribe`、
`speech/prepare`、`speech/configure`、`speech/cancelPreparation` unary 调用与 `speech/follow`
stream 订阅；不开放 `speech/*` 命名空间的其他方法，且严格区分 unary 与 stream（通过
`harness.remote.call` 调用 `speech/follow` 或通过 `harness.remote.stream.open` 打开非
`speech/follow` 的 `speech/*` 端点均以 `METHOD_NOT_ALLOWED` 拒绝）。Host 必须启用对应官方插件，
原生 Gateway 的不可用或执行失败结果原样返回。`speech/prepare` 仅触发后台模型准备（进度通过
`speech/follow` stream 推送）；`speech/transcribe` 因涵盖冷唤醒与本地推理耗时，Host 侧与
TypeScript 客户端网关默认使用 3 分钟超时预算（Host 侧其余 unary 调用保持默认 60 秒，且在途
unary 调用随对端连接关闭一并取消）；超过 2 MiB 的请求（如较长 `speech/transcribe` 音频）由
客户端自动切换至 `harness.remote.transfer.*` 分片传输（受有界传输上限约束，且客户端分片传输
总预算额外留出分片上传余量）。

Harness Remote 固定白名单允许 DSH 0.3 设备目录的 `deviceHub/list`、`deviceHub/requestLogout`
unary 调用与 `deviceHub/presence` stream 订阅；不开放 `deviceHub/*` 的其他方法，且严格区分 unary
与 stream（通过 `harness.remote.call` 调用 `deviceHub/presence` 或通过 `harness.remote.stream.open`
打开其他 `deviceHub/*` 端点均以 `METHOD_NOT_ALLOWED` 拒绝）。所有者校验、能否让某台设备退出由 Host
的设备目录判断，结果原样返回。DSH 0.3 以 `subagents/interruptByUser`（参数 `childSessionId`）取代
`subagents/interruptByParent`，两者都在白名单内，旧 Host 继续使用旧名。

Host 默认开启 DS Bot 的固定接口，可在本机「第三方插件授权」中关闭（`dsBotEnabled: false`）。开启时，Harness Remote 固定白名单允许 DS Bot 插件的 `dsBot/call` unary 调用与 `dsBot/feed` stream 订阅；
不开放 `dsBot/*` 命名空间的其他方法，且严格区分 unary 与 stream（通过 `harness.remote.call`
调用 `dsBot/feed` 或通过 `harness.remote.stream.open` 打开 `dsBot/call` 均以 `METHOD_NOT_ALLOWED`
拒绝）。Host 必须启用 `ds-bot` 插件，原生 Gateway 的不可用或插件自身边界拒绝结果原样返回；
`dsBot/call` 和 `plugin.route.call` 的 `api/bot` 共用 §16.4 的固定操作白名单、请求校验和响应脱敏规则。上游新增 channel 操作不会自动对远端开放。`dsBot/feed` 的队列背压由 DS Bot 负责。经由 `dsBot/call` 返回的成功响应同样会只读旁路喂给
Host `HostAttentionTracker`，保持多端收件箱与盲信号一致。

### 16.1 Request

```json
{
  "v": 1,
  "id": "01KREQUEST...",
  "type": "rpc.request",
  "timestamp": 1786000000000,
  "payload": {
    "method": "harness.remote.call",
    "params": {
      "endpoint": "session/list",
      "payload": { "args": { "_request": {} } }
    }
  }
}
```

### 16.2 Response

```json
{
  "v": 1,
  "id": "01KRESPONSE...",
  "type": "rpc.response",
  "timestamp": 1786000000100,
  "payload": {
    "requestId": "01KREQUEST...",
    "result": { "ok": true, "value": { "items": [] } }
  }
}
```

### 16.3 Error

```json
{
  "v": 1,
  "id": "01KERROR...",
  "type": "rpc.error",
  "timestamp": 1786000000100,
  "payload": {
    "requestId": "01KREQUEST...",
    "code": "SESSION_NOT_FOUND",
    "message": "The session is no longer available.",
    "retryable": false,
    "details": {}
  }
}
```

每个 request 必须恰好产生一个 response 或 error。事件不是 RPC 完成信号。调用端必须按 requestId 关联并在超时后丢弃晚到 response。

调用端在结果未知时不得盲目重发官方 Harness mutation。rc.2 内层 `rpcId` 保持 Harness 的
原生关联语义；alpha 保持官方 Gateway 的 `{ ok, value|error }` envelope；外层 request id
只关联隧道 response/error。

### 第三方插件流（plugin.stream.v1）

Host 通过 `harness.transport.describe` 声明可选能力 `plugin.stream.v1`。没有该能力时 Client 禁止尝试打开。使用现有认证 Noise 连接和独立的 `plugin.stream` RPC，响应为 `{ id }`。所有请求严格校验字段，id 为每条连接内一次性 UUID。

| 方向 | 操作 | 语义 |
| --- | --- | --- |
| Client → Host | `{op:"open", id, deviceId, packageName, endpoint}` | deviceId 必须等于本机 Host，包名及精确端点须匹配活动注册和本机授权 |
| Client → Host | `{op:"data", id, seq, bytes}` | Host 插件读取后才返回 RPC 成功 |
| Host → Client | `plugin.stream.frame` 事件携带 `{op:"data", id, seq, bytes}` | Client 读取后发送 `{op:"ack", id, seq}` RPC |
| 双向 | `{op:"close", id}` | Client 走 RPC，Host 走同名帧事件，关闭幂等 |

两个方向独立从 seq 0 连续递增，每方向窗口一帧，bytes 为 1–24576 字节的规范 Base64。单帧等待消费最多 30 秒。每条连接最多 16 条活动流，累计最多打开 65536 个不同 ID。重复、乱序或超时终止对应传输，不续传、不重放。权限仅绑定已认证连接上的授权设备和插件处理函数，绝不解析为地址、端口、通用 Typert 调用或 transfer。旧 Client 不使用新能力，既有方法与事件保持原义。

### 16.4 plugin.route.call

`plugin.route.call`（capability `plugin.route.v1`）把 Host 本机其他 DSH 插件的 HTTP 路由
通过认证业务通道转发给远程 Client。Host 与 Client
除下述 `plugin.http` 按包授权调用和独立的 `grind` 操作外，控制入口只接受 `route` 精确等于固定白名单中的 `api/bot`、`api/session/uploadFileBinary` 和 `plugin/git-worktree/worktree`；其他插件路径、官方
Harness RPC 路径、路径规范化变体及 query 均以 `INVALID_MESSAGE` 拒绝，不进入本机
Connection handler。不得通过该入口绕过 Harness Remote allowlist、Remote 设置限制或
终端归属与输入权校验。`api/bot` 的 `body` 只允许 `{ endpoint, payload? }`，`payload` 为普通 JSON
对象或 `null`（数组与原始值拒绝）；额外顶层字段拒绝。Host 在进入任何本机 carrier 前
按 `endpoint` 执行编译期固定操作白名单，新增上游操作默认拒绝。

移动端学习面板使用 `{ route: "grind", body: { method, operation, query?, payload? } }`。
GET 只带结构化 query，POST 只带 JSON 对象 payload。操作及字段白名单见
[`grindRequestSchema`](../packages/protocol/src/grind.ts)。Host 只在当前已认证且未断开的 owner Peer 上调用
由 Loader 确认属于已启用 `dsh-grind` 的原始内存处理函数。Remote 必须在 Grind 注册路由前加载，
未观察到注册、处理函数被替换或身份缺失均拒绝。没有 URL 转发、网页授权、网络回退或写操作重试。
客户端随应用打包 Grind 原版面板，关闭或切换 Host 时销毁。允许选择 Host 已配置的模型、移入回收站和恢复课程、导入导出课程 JSON。永久删除、插件管理、密钥设置和按 Host 文件路径导入均不开放。
开课可附带最多 300 字的学习要求。续讲仅传会话 ID，错题追练按片段打开、作答或跳过，仅作答携带答案。
备考资料搜索通过 `web/materials` 预览（GET）和主动搜索（POST），仅传关键词与语言。使用 `web/add` 时只接受 Grind 的搜索结果编号及考纲或试卷类型，拒绝传入 URL、付费读取参数及工作区文件路径。
开课材料只接受聊天文本或 Grind 资料 ID，拒绝桌面端文件来源。课程导入只接受课程 JSON，内部课节与资料内容由 Grind 继续校验。
语音只返回 Host 已配置音色的标识和名称及可用状态，合成仅允许文本、音色、语言和优先级。禁止传入服务地址、密钥或安装命令。课堂和笔记 HTML 只交给原生保存对话框，不在 WebView 执行。音频和导出仍受单条加密消息上限约束。
手机选择的资料经 `book/chunk` 顺序传输，单片 768 KiB（末片可短），单份上限 32 MiB。每个连接仅暂存一份，断开立即清理，空闲 60 秒清理。分片不能跨插件注册拼接，文件名拒绝路径分隔符、控制字符和单独的 `.`、`..`。只在收齐后向已验证的 Grind 处理函数提交一次 `book/add` 或 `book/photos`，不接受客户端直接调用二者。

`plugin/git-worktree/worktree` 只接受 `{ workspaceId, repoPath, branch, cutout?, name? }`。
Host 从官方 `workspace/follow` 读取已注册工作区。Host 要求 `repoPath` 等于该工作区的主 Git 仓库根目录。
Host 允许祖先目录中的系统符号链接。Host 拒绝源目录自身和 worktree 布局中的符号链接。
Host 转发时删除 `workspaceId`，并将 `repoPath` 改为真实路径。
Host 拒绝空白 `name`、控制字符、路径分隔符和 `..`。
Host 要求返回的目录位于源仓库的 `.dsh/gitworktree` 直属目录下，且与源仓库共享 Git 数据目录。
Host 只返回已验证的 `path` 和 `created`。远程工具调用 `workspace/create` 注册该目录。
调用方可用返回的 `workspaceId` 调用 `remote_create_session`。
远程工具用 `operationId` 保存创建结果。HTTP 500 等结果为 `unknown`，调用方不得自动重试。
注册失败时，回执保留已知路径供用户检查。

[DS-Bot v0.5.0](https://github.com/Fei-Craft/DS-Bot/tree/v0.5.0) 在下述基线上新增六个命名操作：
`worker-page`、`worker-inspect`、`worker-start`、`worker-send`、`worker-stop` 和 `set-all-work-mode`。
Host 在支持原生 RPC 的 `hello.capabilities` 中追加 `remote-worker-routes`，App 同时确认 `state.work.workers` 存在才显示管理入口。
群聊分页只传群聊归属，查看、追问和停止保留所属成员与群聊 ID。追问与停止携带 Worker revision，创建和追问使用独立 requestId，不自动重放。
Worker 运行状态按所属 Bot 或群聊汇总到 Attention，不创建额外 Harness 会话。切换工作模式需单独确认。
以上六个操作、工作模式与 Worker 配置、`file-text`、`markdown-image` 均要求原生 RPC，不回落到本机 HTTP。

2026-12-04 对齐 [DS-Bot v0.4.6](https://github.com/Fei2411/DS-Bot/tree/v0.4.6)：
暴露团队与会话相关命名 endpoint（含模型供应商（0.4.3 起的 `provider-detail`/`provider-save` 编辑）、密钥、连接器、IM、部分电脑/浏览器辅助动作、诊断、头像、分组、记忆编辑与 Side Chat），并保留旧 Host 兼容端点 `btw`、`btw-cancel`、`room-continue`、`bot-new-part`、`bot-open-part`，以及 `provider-models-save`（仅 DS-Bot <0.4.6 主机可用，0.4.6 起由 `provider-detail`/`provider-save` 取代，新版主机将其视为未分类端点并拒绝）。
上游 0.4.5 起退役了 per-Bot 后台任务：`bot-move-to-background`、`bot-stop-task`、`bot-task-send` 在 0.4.5+ 主机上固定返回 `{ ok: false, error: { code: 'bot/unsupported' } }`（Client 应按错误码降级为提示，不匹配文案、不重试），`bot-task-read` 仍为遗留归档只读；旧主机上这些端点照常工作。
精确清单见 `packages/plugin/src/plugin-route-bridge.ts` 的 `BOT_REMOTE_OPERATIONS`（由 `PluginRouteBridge` 与 `HarnessRemoteBridge` `dsBot/call` 共享）；
独立上游快照见 `packages/plugin/tests/fixtures/ds-bot-v0.4.6-endpoints.json`（快照为上游 v0.4.6 `remote-endpoints.js` 的 `TEAM_ENDPOINTS` 减去 `dsh-update-install` 与 `push-register`/`push-unregister`，共 178 个端点，加上上述 6 个旧 Host 兼容端点）。
安全与宿主专有端点（如 `dsh-update-install`、`phone-*`、大部分 `computer-*` 如截屏/键鼠抢占/系统权限/前置允许、本地 `folder-pick`、`browser-wait`/`browser-result`、`connector-import*`）不在远程白名单中，调用直接返回 `INVALID_MESSAGE`。
- 请求归一化：禁止远程创建脚本定时任务；`computer-app-answer` 只接受 `once` 和 `deny`；`approval-answer` 的 `choice` 严格限制为 `'allow' | 'reject'`；`image` 禁止携带非空 `parent`；`set-prefs` 剥离 `css` 及桌面端外观键（`mode`、`uiFont`、`codeFont`、`fontSize`、`lineHeight`、`material`）。
- 响应脱敏（200 JSON / `dsBot/call` 成功值）：`folders` 剥离 `data`；`state`、返回状态的变更操作及实时状态事件按上游 remoteState 规则剥离本机公告、云账号、Side App、异常会话、已解析视图和手机网络诊断字段，同时剥离 `userQuestions`、`sessionQueues`、`api`、`telemetryPrompt`、`releaseNotes`、`phone.pairing` 以及 `work.approvals[*].alwaysAllow`。
其余已放行操作仅能通过既有认证 Remote 通道调用，业务校验由 DS-Bot 执行；不新增 HTTP 路径或通用 endpoint 通配符。
原有消息/响应大小（`MAX_SECURE_MESSAGE_BYTES`）与固定 30 秒调用预算保持不变，超大图片或长操作仍受此边界限制；Client 可在支持的 `dsBot/call` 文件下载上按 `file-download-chunks` 能力分块拉取。
这表示 Host 命名接口受控转发覆盖，不表示 Android 原生界面已支持所有功能。

`group-rows { roomId, from, to?, anchor? }` 读取群聊账簿中某轮的行，`open` 表示该轮仍在增长；
它也是轮次结束后仍能显示成员回复正文的唯一读取入口。该 operation 于 0.6.4 加入白名单：
更早的 Remote Host 在进入本机 carrier 前即以 `INVALID_MESSAGE` 拒绝，`ds-bot` 0.3.1 及更早则
返回 `{ ok: false, error: { code: "bot/not-found", message: "Unknown endpoint group-rows" } }`。
Android 对两种拒绝都退回既有的 `room-progress`，不再匹配版本相关的错误文案；`room-progress`
只返回仍在进行的轮次（Host 在轮次结束时删除该条目），因此降级路径只能在轮次进行中补齐行，
已结束轮次继续依赖历史详情与本机缓存。`group-rows` 另带 `active`，表示群聊此刻是否在工作：
最新一轮在下一条消息产生下一个锚点前始终 `open: true`，客户端据 `active: false` 停止轮询，
旧 DS Bot 不返回该字段时仍只看 `open`。

`view-reply` 转发 DS Bot 0.2.0 / 0.2.1 交互卡片的 `sessionId`、`viewId`、`action`、`values`，
用于选择、确认、表单及 0.2.1 的 `submit` 提交；公式输入通过 `values.inputs` 传递。
待答卡片身份、答案合法性及重复提交由 Host 上 DS Bot 原生
handler 校验；Remote 保留既有认证、消息大小与超时边界，不重放提交。

DS Bot 0.2.1 旁问：`btw { sessionId, text }` 返回卡片 ID，`btw-cancel { sessionId, id }`
只取消该旁问；不调用 Harness interrupt。答案通过 `state.btwCards[botId]` 刷新，旧分段
由 `earlier.btw` 返回，均不投影为 Harness 对话事件或写入本机历史。Android 在普通 `send`
前识别精确的 `/btw` 命令；空问题、群聊或旧 Bot 不支持时保留草稿并拒绝，不降级为普通 Prompt。
`room-continue { roomId }` 由原生 Host 恢复达到接力上限的群聊，Android 依据 `room.paused`
展示继续入口；不在 Client 实现接力计数或重放。所有 mutation 继续遵循原有不自动重试规则。
Android 卡片使用固定声明式 schema（已扩展支持 DS-Bot v0.4.1 图表与视图节点）和受限表达式解释器，支持本地计算与 SVG 图表；
HTML 仅展示摘要和主机打开提示，不执行 HTML/脚本，不增加网络访问或通用 RPC。

未知或未放行 endpoint 返回 `INVALID_MESSAGE`，浏览器兼容入口显示
`remote-plugin/operation-not-allowed` 原生错误封装。

```json
{ "params": { "route": "api/bot", "body": { "endpoint": "state", "payload": null } } }
```

Result 为 `{ "status": number, "json": unknown }`，即本机路由的 HTTP 状态码与经上述规则脱敏后的 JSON
响应体。请求与响应序列化后都不得超过 `MAX_SECURE_MESSAGE_BYTES`（`api/session/uploadFileBinary` 转传路径按传输上限校验）；单次调用超时 30s。
Host 未注入本机路由服务时不得宣告 `plugin.route.v1`，此时 `plugin.route.call` 返回
`FEATURE_NOT_SUPPORTED`。

对于 `api/bot`，`PluginRouteBridge` 在注入了 `localDsBotCall` 且未处于 30s 终端不可用冷却期时，优先直调本机 `dsBot/call` RPC；仅当返回终端不可用错误码（`gateway/not-found`、`gateway/invocation-unavailable`、`METHOD_NOT_FOUND`）时切换 30s HTTP 冷却并回落到本地 HTTP / Shared Fetch 路径（非终端失败直接报错，不重放 mutation）。在 Shared Fetch 路径下，Host 优先通过官方 Connection 的 `createSharedFetchHandler('/api')` 调用已注册的本机 Fetch 路由；进入此处的 peer 已通过 Remote channel 的账号、信任与加密校验，无需 HTTP listener 或浏览器 Cookie，适用于 Desktop。仅旧版缺少该 carrier 时使用认证后的 loopback HTTP（401 仅当只读操作且重新换取 Cookie 成功时取消原响应体并重试一次）；不存在可用 carrier 时返回 503，未注册路由保留官方 404。
`plugin/git-worktree/worktree` 是 webServer 路由。Host 只通过认证后的 loopback HTTP 调用它。Host 不重试创建请求。

按包授权的 HTTP 调用仍使用 `plugin.route.call`。参数为 `{ route: "plugin.http", body: { packageName, endpoint, payload? } }`。例如 `fetch POST /api/notes/list` 的 `payload` 必须是 JSON 对象，`web GET /notes/summary` 不带 `payload`。Host 必须同时匹配本机授权快照和当前 Loader 包、载体、HTTP 方法与精确路径。查询串、前缀匹配、重定向、自定义请求头、流式请求、跨源地址以及内置保留接口均不开放（唯一受审的内置 RPC 通道例外是 `@deepseek-ai/dsh-timeline` 的 `web POST /timeline/edit`：默认未授权，须在 Host 本机 `remoteRpcPluginGrants` 显式授权且可随时撤销，每次调用交叉核验活动 Fiber 的 `client-connection: /timeline rpc channel` 归属、`webServer` 唯一 `/timeline` 需认证前缀路由且无同名 exact 遮蔽后，在当前已认证 owner Peer 上进程内派发，不放开任意前缀或其余 `@deepseek-ai/*` 路由）。路径为 2 至 12 段，键最长 256 字符。响应为有界 `{ status, json }`，不透传响应头或错误正文。旧 Host 拒绝未知路由，不重放请求。

浏览器通过本机 `plugin.route.resolve` 确认该路径由本机同名插件注册，再将请求绑定当前选中的 Harness Host。插件授权仅在 Host 本机设置，Client 的注册记录不能代替 Host 授权。DS Bot 的固定接口不占用附加授权额度，须实时确认 `fetch POST /api/bot` 归属 `ds-bot` 包，始终经过原有专用操作校验与脱敏，不接受通用 HTTP 转发。

DS Bot 浏览器兼容入口在 Client bundle 注册时安装，仅拦截同源 `POST api/bot`（含文档代理前缀）。
每次请求先通过本机控制接口读取当前 authority；控制 HTTP 请求必须使用官方
`{ type: "client-request", rpcId, method, payload }`，响应按 `rpcId` 关联。只有明确的本地模式
才调用原始本地路由；远程模式断线、缺少 capability 或当前使用 CodeX/ACP 会话目录时拒绝，
不得回落到本地数据。成功 roster 或会话创建/更新响应发布前，Client 校验响应引用的
Bot 当前/历史 Session、群聊及成员 Session、Agent Session 已存在于官方 Session 目录。
Agent 的 roster ID 不作为 Session ID。目录缺少引用时通过公开 `sessions.refresh` 最多
刷新两次（第一次可能加入创建前已在途的旧 baseline）；仍缺少 ID、刷新失败或没有可用
刷新方法时拒绝发布。`phase=ready` 是官方目录单调的初始化状态，不代表本次刷新成功；
不能仅据此发布新 ID。已可解析的 Session 无需额外刷新，无 roster 的 `state.unchanged`
响应不引入新 Session。不创建另一套 Session 实例或写入持久化。以上属于 DS Bot 的
兼容入口，不代表任意插件前端已完成适配。

该兼容入口的拒绝使用 DS Bot 原生的 HTTP 200 + `{ ok: false, error: { code, message,
details } }`；这不是调用成功，Client 必须读取 `ok`。断线、Host 缺少路由能力、CodeX/ACP
catalog、Host 未注册 `api/bot`（404）、Host carrier 不可用（503）及 Session catalog
未就绪分别返回固定错误码与安全说明，不以统一 HTTP 502 隐藏原因。取消仍拒绝 fetch。
Host 的 Bot/Agent 界面模式仅为页面本地偏好，不影响 `api/bot` 的注册；Host 需在连接的
同一 DSH 实例/profile 中启用 `ds-bot`。

## 17. Capability

以下示例节选 Noise 认证后 `harness.transport.describe` 的能力项。`transport.relay` 等传输能力在 §10.3 的 Control 握手中协商。

```json
{
  "capabilities": [
    "harness.remote.v3",
    "harness.remote.transfer.v1",
    "remote.session.list.archive-filter.v1",
    "workspace.upload.v1",
    "workspace.upload.binary.v1"
  ]
}
```

建立 Noise channel 后，Client 先调用 `harness.transport.describe`。基本请求为 `{}`，结果含 `capabilities`（最多 128 项），可选 `workspaceTypes`（最多 32 项）。同链路 IPv6 探测的可选参数和结果见下文 DSH Web LAN handoff。当前 Host 按实际注入服务动态返回
`harness.remote.v1` 或 `harness.remote.v3`，不得宣告不存在的 carrier。
Host 用本地 Peer 对 `session/list` 发送 `{ args: { __remoteCapabilityProbe: true } }`，在 5 秒内收到 `gateway/arguments-invalid` 才确认 Session carrier 可用。该探测不读取会话列表。端点不可调用时撤去对应 Harness 能力，意外成功、超时或其他未识别错误使探测失败。
Typert Host 必须只宣告与本机 Session wire 对应的一项：v0.1.2 使用
`harness.remote.v1`，采用 Session V3 的 Host 使用 `harness.remote.v3`；禁止同时宣告两项。旧 Host 返回
`METHOD_NOT_FOUND` 时，当前 Plugin Client 与 Android 必须拒绝连接，不得按版本号推测 ApiProxy 能力。

支持 `remote.history.compact.v1` 的 Host 接受加密 RPC `remote.history.configure`，
基础 Params 为严格的 `{ "compact": boolean }`，Result 回显所接受的参数。
模式默认为 `false`，仅绑定当前已认证连接，断线后重置；不修改 Host 配置或会话原始记录，
不影响其他 Client。移动端在打开会话前确保当前连接采用全局偏好，重连后重新设置。
Android / iOS 共享 Client 对同一连接、相同能力下连续相同的设置共用在途请求或已确认的结果。
设置变化按顺序发送。请求失败或回显不符时不复用该结果。
未声明该能力的旧 Host 不发送此 RPC，也不在移动端做本地精简兜底。

精简作用于 Typert `session/page|history` 与 `session/follow` snapshot、
CodeX 和 ACP 的 `dsh/sessionHistory`，包括既有分块 transfer 路径。保留正文、历史记录顺序、
seq/cursor/throughSeq/hasMore、轮次生命周期及工具关联/错误状态；工具参数和输出转为有界摘要，
省略完整工具展示投影。实时流与审批原样传递，允许的 RPC/权限边界不变。
关闭模式后重新打开会话加载完整历史；CodeX 已有的详情句柄与按需读取继续有效。
此能力只减少 Host → Client 历史载荷，不保证减少后端读取历史成本。

Host 同时声明 `remote.history.filter-tools.v1` 时，Client 可用严格的
`{ "compact": true, "filterTools": true }` 开启历史工具过滤。再次发送基础参数即关闭过滤。
仅对历史页和首屏快照执行。Host 在摘要前按调用 ID 匹配同页内的成功调用、分派、结果和助手消息内的调用块。
跨页、未完成、失败、关联不明确的调用，以及图片、文件交付、交互、智能 UI 和 Bot 群聊内容继续走摘要路径。
保留助手消息外层、用量、轮次状态和原有序号，实时事件与审批不参与过滤。

实际过滤的页额外返回 `compactOldestSeq`（过滤前页内最小非负安全整数序号），原 `cursor`、`throughSeq`、
`hasMore` 和 ACP `oldestSeq` 不变。Client 用该边界作为下一页的 `beforeSeq`，必须严格向前推进。
即使 `records` 或 `events` 为空也可继续。移动端一次自动续读最多请求三页，仍有历史时保留手动入口。

Session V3 最终 `assistant/message.data.stream` 是逐块回放数据，精简投影省略该字段；正文、
reasoning、工具关联、`source` 模型信息与 `surfaceOp` 仍以最终 `message` 与事件字段为准。省略前，
若顶层 `data.usage` 缺失（`undefined` 或 `null`），Host 把 `stream` 中最后一个
`{ type: "chunk", chunk: { type: "usage", usage } }` 的 `usage` 提升为 `data.usage`，与 Android
`data.usage ?? stream` 的回退语义一致；已有顶层 `data.usage` 时保持其优先级，没有 usage chunk 时不补字段。
§19 对 `data.stream` 的必需约束针对完整历史，精简投影只发给按连接显式开启该模式的 Client。
Android / iOS 共享 Client 和 HarmonyOS 支持按连接发送 `remote.history.configure`。Desktop Client 默认接收完整历史。其他 Client 开启精简前，必须先确认自身不依赖 `data.stream`。

CodeX 虚拟 Harness 把 App Server `thread/tokenUsage/updated` 通知归一为两个会话投影 key 随既有 projection 帧与 `session/list`
摘要下发，与 DSH Harness / ACP 的同名投影同形：`tokenUsage`
`{ uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }`（互斥四桶，
CodeX 口径 `input_tokens` 含缓存读/写，未缓存值由差值得出）与 `contextPressure`
`{ used, size, ratio }`（`used` 取最近一轮总 token，是展示参考值而非计费输入；载荷
缺最近一轮数据时发 `contextPressure: null` 显式清除旧值——投影合并为 key 级，省略
会让客户端保留上一次的占用率；此时仅累计用量更新，避免会话累计值被误当单轮窗口占用）。
解析失败的畸形帧静默忽略，不产生错误或降级。ACP 后端沿用既有 `contextPressure`
投影与事件级 usage；两 key 均不改变任何 RPC 方法或线格式。

普通工具正文的默认摘要在 512 字符截断；但已识别的 DS Bot 群聊轮次载荷
（`{"replies":[...],"passed":N}`）属于会话正文而非工具诊断，改为**有界结构化保留**：
只保留 `replies` 条目的原语字段、原始顺序、每条正文上限、条目上限与单条投影上限，
发生裁剪时在顶层追加 `"truncated":true`。输出仍是合法 `{"replies":[...]}`，未升级的
Client 仍可解析；整个投影另有文档级预算，保证 `session/follow` snapshot（无 transfer 兜底）
远低于安全帧上限。无法解析、空 `replies` 或非该形状的正文继续走 512 字符摘要。
精简投影是只读的，不修改原始记录，也不改变错误状态。

ACP 的 `agent.acp.v1` / `agent.acp.transfer.v1` 及 `agent.acp.<backend>.v1` 声明表示
Host 已启用且实现该后端协议，不代表 CLI 已初始化完成。ACP 后台初始化不阻塞 Harness Remote
上线；初始化中或启动失败时，`workspaceTypes` 对应项的 `available` 必须为 `false`，数据面调用
返回不可用。关闭的后端不声明能力；明确选择的后端不可用时禁止转发到其他后端。后端就绪后，
再次调用 `harness.transport.describe` 可取得最新可用性，无需重新建立加密连接。

`workspace.upload.v1` 声明独立的当前会话工作区根目录上传能力，固定方法为
`workspace.upload.open|chunk|commit|abort`。Client 必须以加密通道内的
`harness.transport.describe` 结果确认该能力；它不表示任意目录可写，也不扩展原生
附件、图片 transfer 或只读预览 allowlist。协议详见 [Workspace upload](#workspace-upload)。
其可选扩展 `workspace.upload.binary.v1` 只在上传服务实际可用且声明基础能力时，
通过认证后的 describe 返回；初始协调握手和旧版 JSON 上传不变。
未声明该能力时不调用上传 RPC；旧 Host 的入口保持禁用。

`remote.session.events.v1` 声明 Host 的 `$events` 流具备真实转发能力（而非缺少 `@deepseek-ai/dsh-api-remotes` 时的空转兜底），会持续推送 `api-session/added|removed|status|activity|error` 事件，且 `session/control` 与 `workspace/list` 语义就绪；Client 据此可停止周期性全量 `session/list` 轮询，改为增量更新并在新建/移除未知根会话时按需同步工作区目录。

`remote.session.list.archive-filter.v1` 声明 Host 已接入本地归档注册表（`workspaceRegistry.archivedSessionIds`），且 `session/list` 支持按需归档筛选与轻量裁剪：显式 `archivedFilter: "active"` 会排除 `archivedSessionIds` 中的会话及其 `origin === "subagent"` 后代（保留已归档会话分叉出的独立活跃会话）；`archivedFilter: "archived"` 仅返回已归档会话；`archivedFilter: "all"` 返回全量会话。对支持该能力的 Client，默认列表请求应显式附带 `archivedFilter: "active"`，查看已归档列表时按需附带 `"archived"`（未宣告该能力时不得发送 `archivedFilter`）。为兼顾未升级客户端与第三方客户端在所有传输路径（含 `Relay` 与 `LAN`/`P2P`/`TURN`）下的「全部 / 已归档 / 取消归档」兼容性，当省略 `archivedFilter` 时，Host 统一默认按 `"all"` 处理；所有以 `"archived"` 或 `"all"` 返回的已归档会话及其 subagent 后代均会被裁剪为仅保留标题（`title` 与 `projections.values.title`），且超过 `2,048` 行预算时严格优先保留未归档活跃根会话。

### 17.1 工作区类型能力声明（workspaceTypes）

为支持 Web 等客户端动态渲染工作区类型选择器并避免在前端硬编码判断，Host 在 `harness.transport.describe`
响应中提供结构化的工作区类型列表 `workspaceTypes`：

```json
{
  "capabilities": [
    "harness.remote.v3",
    "harness.remote.transfer.v1",
    "codex.appserver.v1",
    "codex.appserver.transfer.v1"
  ],
  "workspaceTypes": [
    {
      "id": "codex",
      "name": "CodeX",
      "capability": "codex.appserver.v1",
      "available": true
    }
  ]
}
```

#### 概念区分

在 Remote 协议中明确区分以下三层概念：

1. **工作区类型（workspace type）**：
   - 表示 Host 支持的工作区类型与协议载体形态（例如 CodeX）。
   - `id` 使用稳定的小写标识符（如 `codex`）；`name` 仅用于展示（如 `CodeX`）；`capability` 为关联的底层能力标识（如 `codex.appserver.v1`）；`available` 表示当前真实可调用。
   - Web 端与客户端通过遍历 `workspaceTypes` 动态渲染工作区类型入口，无需为新类型增加前端分支判断。
   - 严禁将项目路径、会话内容、prompt、文件内容或 tool output 放入能力描述响应。
2. **工作区 / 项目（workspace / project）**：
   - 表示 Host 上的具体项目目录实体（例如 CodeX 的具体 project root 目录，或 Harness 原生 workspace 目录）。
   - 具体项目依然通过各工作区领域的数据面接口（例如 `project/list`、`thread/list` 中的 cwd 或 Harness workspace 列表）获取，绝不混入类型声明。
3. **会话（session / thread）**：
   - 表示在具体工作区/项目上下文中的具体交互会话。
   - 例如 CodeX Thread（`codex:<threadId>`）或 Harness Session ID，由各会话生命周期与消息流管理。

#### 准确性与兼容约束

1. **真实可用性判定**：
   - 只有真实可调用工作区运行时（如 CodeX App Server）且能力协商完成（`account/read` 成功确认已登录）时，才声明 `available: true`。
   - 若服务启动失败、权限不足、未登录、协议不兼容或能力未协商成功，必须返回不可用或直接省略该条目，严禁仅根据本地安装文件存在就声明可用。
2. **双向兼容性**：
   - 继续保留现有的 `capabilities` 字符串数组；不支持 `workspaceTypes` 的旧客户端仍可通过 `codex.appserver.v1` 工作。
   - 新客户端支持读取 `workspaceTypes`，并在未提供时平滑回退；遇到 malformed 数据安全容错，不得崩溃。
   - 不修改现有的 Harness Remote、WebRTC、Relay、Noise 加密和 Server 中继协议。
3. **新增工作区类型扩展规范**：
   - 后续扩展新的工作区类型时，必须配套提供：
     1. 对应的 `capability` 标识；
     2. `workspaceTypes` 中的声明条目（稳定小写 `id` 与展示名称 `name`）；
     3. 对应的数据面 RPC / Stream / Event allowlist 策略及通道隔离实现。

Web 接入时，`workspaceTypes` 是现有 `harness.transport.describe` 响应的可选加法字段，
无需修改 Server 中继或握手协议。既有 Harness / CodeX 数据面应直接复用；新客户端优先读取
有效的类型条目及 `available`，旧 Host 未提供该字段时才沿用 `capabilities` 判断。类型列表
不是 Harness 入口的完整替代：当前 Host 单独声明 CodeX 和已启用的 ACP 后端，Harness
入口由 `harness.remote.v1|v3` 能力决定。未知类型可以展示其 `name`，
但只有已有对应 RPC / 数据面处理器时才允许进入，不得据类型声明代理任意方法。

Typert Remote contract 随 Desktop Plugin 发布物升级，新增的可选业务能力保持加法兼容。
rc.2 ApiProxy 已明确移除。当前实现不翻译 rc.2 与 Typert 的完整 Harness 业务模型：本地与远端
双方缺少官方 carrier，或旧 Session 格式的 Desktop 遇到 V3 Host 时，必须在选择 Harness 目标、创建 Workspace 或其它 mutation 前
返回 `HARNESS_VERSION_INCOMPATIBLE`。

当前兼容范围见[版本兼容](compatibility.zh.md)。Plugin Client 与 Android 必须在加密通道中探测 capability，不能从 clientVersion 推测或降级到已退役 ApiProxy。

### 跨机器会话传输

经已认证的 Noise 通道调用。源 Host 通过 `harness.transport.describe` 声明
`session.transfer.export.v1`，目标 Host 声明 `session.transfer.import.v1`。
两个能力独立。操作范围为单个普通 Harness 会话或源工作区的普通会话。

| 方法 | 请求 | 成功结果 |
| --- | --- | --- |
| `session.transfer.export.open` | `{scope: {kind: "session", sessionId} \| {kind: "workspace", workspaceId}}` | `{handle, sessions: [{sessionId, throughSeq}], chunkBytes}` |
| `session.transfer.export.read` | `{handle, sessionId, offset}` | `{offset, data, totalBytes?, sha256?}` |
| `session.transfer.export.close` | `{handle}` | `{}` |
| `session.transfer.import.open` | `{workspaceId, batchId, sourceSessionId, formatVersion: 1}` | `{handle, chunkBytes, maxBytes}` |
| `session.transfer.import.chunk` | `{handle, offset, data}` | `{receivedBytes}` |
| `session.transfer.import.commit` | `{handle, requestId, totalBytes, sha256}` | `{sessionId, workspaceAttached}` |
| `session.transfer.import.status` | `{batchId, requestId}` | `{status: "unknown"}` 或 `{status: "completed", sessionId, workspaceAttached}`。失败的提交返回原 RPC 错误。取得新会话写句柄后若写入失败，SESSION_TRANSFER_WRITE_FAILED 的 details.sessionId 标识可能未完整写入的目标记录。 |
| `session.transfer.import.abort` | `{handle}` | `{}` |

源 Host 固定清单与包含边界 `throughSeq`，按会话将
`{formatVersion: 1, version, createdAt, inheritedEventCount, events}`
编码为 UTF-8 JSON，再 gzip 压缩。源端原会话与工作区只读。
每次开始读取一条会话时 `offset` 从 0 开始。数据块为标准 Base64，
字节偏移按压缩数据计算，最后一块返回总压缩字节数及其小写十六进制 SHA-256。
导入按连续偏移上传。每块最多 256 KiB，每条会话压缩及解压后均最多 8 MiB，
事件最多 50,000 条，一次工作区导出最多 2,048 条候选会话。
工作区范围跳过子会话与没有可复制轮次的会话。

目标 Host 校验数据及目标工作区，将导入历史中的工作目录变更事件指向目标工作区。
源端 worktree 创建及 Forge worktree 状态记录替换为可忽略的记录，保留事件序号和继承边界。
官方 Harness 服务验证处理后的历史、持久化新会话并附加工作区。源会话 ID 只用于标识传输，目标 Host 生成新 ID。附件文件和跨会话关系
暂不迁移。提交结果中的 `workspaceAttached: false` 表示历史已持久化，工作区附加失败。
句柄绑定连接，闲置五分钟或连接关闭后释放。提交结果按设备、批次和请求 ID 在
Host 进程内保留五分钟。断线后先查询结果，`unknown` 也可能表示结果已过期，
此时客户端不得自动重提。状态查询可以等待进行中的提交结束。

## 18. 历史数据结构（已废弃）

§18.1–18.6 是冻结 Android 原型的旧投影，已在代码中清除，不是 Plugin Host 可接受或
发出的结构。当前业务结构以官方 Typert Remote contract 为准；rc.2 的以下定义仅作历史记录。

原结构包括：SystemInfo、WorkspaceInfo、SessionSummary（含 status/createdAt/lastSeq）、
Message（含 role/content 数组）、ToolCall（含 callId/input/output）和 PermissionRequest
（含 status/expiresAt）。这些类型不再出现在 `packages/protocol` 中。

## 19. Core RPC Methods

旧 Core RPC（`system.info`、`workspace.get`、`sessions.list`、`sessions.get`、`sessions.create`、
`session.send`、`session.stop`、`permissions.respond`、`connection.ping`、`sync.from`）
均已退出 Plugin 协议，Host 必须拒绝。

### 已退役 ApiProxy carrier

`harness.api.*` RPC、`harness.api.v1` / `harness.api.transfer.v1` capability 和相应事件仅保留于部分旧 Client 类型中。当前 Host 不注册这些路由，不能将它们作为安装或调用示例。旧定义可从版本历史追溯；当前业务使用下述 Typert carrier。

### Harness Typert Remote bridge

`harness.remote.v1` 只承载 `dsh-v0.1.2-alpha.1`–`rc.1` 官方 `TypertGateway` 已编码的 carrier
envelope；`harness.remote.v3` 承载相同官方 carrier 与 Session V3
业务 envelope。Plugin 不解析或重建远端 Harness Session、Workspace、Approval、Question 等业务模型，也不
注册第二套 Remote namespace。

两项 capability 复用相同的 `harness.remote.call`、stream 与 transfer RPC。它们的区别是
Session 业务语义：V3 使用 `SessionWireHeader.version = 3` 与 `isSeeded`，replacement surface
operation 使用 `{ op: "replace", startSeq, endSeq }`，实时 Assistant 输出使用
`assistant-stream` frame，并要求最终 `assistant/message.data.stream`（指完整历史；连接显式开启的
`remote.history.compact.v1` 精简投影可省略，见 §17）。v0.1.2 的 replacement 使用
`{ op: "replace", start, end }`。Session V3 Desktop 可打开旧 Typert Host 的工作区；旧 Session 格式的 Desktop 拒绝 V3 Host。Android / iOS 共享 Client 按 Host 宣告的格式读取 Session。

#### `harness.remote.call`

Params：

```json
{
  "endpoint": "workspace/create",
  "payload": { "args": { "request": { "path": "/workspace/project" } } }
}
```

当 `endpoint === "session/list"` 时，`harness.remote.call` 可选接收外层字段 `archivedFilter?: "active" | "archived" | "all"`（无论 `Relay` 还是非 `Relay` 通道，缺省时统一按 `"all"` 处理以保持旧版及第三方客户端的「全部 / 已归档」视图兼容，支持该能力的客户端默认列表应显式传 `"active"`；已归档行在 `"archived"` / `"all"` 视图中仅保留标题投影）；该字段绝不注入上游 Typert `payload`，对其他 `endpoint` 传入 `archivedFilter` 必须 fail-closed 拒绝并返回 `INVALID_MESSAGE`。

`workspace/create` 可在 Host 用户权限下递归创建缺失目录，独立于终端开关。Host 在写入前
拒绝空路径、NUL、相对路径与根目录；创建和官方注册必须使用完全相同的路径（保留空格及
符号链接路径语义）。官方注册失败时保留已创建目录，不执行递归清理。此授权只适用于
Harness 工作区创建，不新增通用写入 RPC，不改变 CodeX `project/create` 的已有目录限制。

Result 必须保持官方 Connection RPC 结果：`{ "ok": true, "value"?: ... }` 或
`{ "ok": false, "error": { "code", "message", "details" } }`。Host 通过启动时捕获的本地
Gateway dispatcher 调用，禁止回到已切换的 Client facade 形成递归。
Harness `0.2.1-rc.1` 要求显式 Peer：仅在 ConnectionController 完成账号成员与本地信任认证后，
为每条连接创建官方 owner Peer。该 Peer 只在 Host 内持有，绑定该连接的 RPC、stream、
`$events/result` 与插件 Fetch 路由，断线即 dispose；Client 不得提供 principal/Peer，
不得共享浏览器 Peer 或在重连时复用已销毁 Peer。Remote 固定 allowlist 仍独立生效。

固定 allowlist 包括原生 UI 所需的 Session、Workspace、Commands、Goals、Settings、
Credentials、LLM、Skills、Subagents、Message Feedback、Plugin Inventory、File References、
Session Reference、只读 `directoryPicker/list`、单次调用 `directoryPicker/createDirectory` 与布尔能力探测 `session/canOpenWorkspacePath`
endpoints、只读 `remoteAccess/follow`，以及 Gateway 内部的 `$events` 和
`$events/result`。明确禁止 `directoryPicker/pick`、
`session/openWorkspacePath`、Settings/native open、动态 Cordis package/source/runtime 操作、
Agent Preset copy/delete 和任何未列出的 endpoint。对于智能体协作（Agent Team），固定 allowlist 仅包含 `agentTeams/setEnabled` 一个 unary 端点，不按 `agentTeams/*` 命名空间开放其他方法，且禁止经 `harness.remote.stream.open` 打开。内置 endpoint 必须命中代码内固定集合，不能
根据 Typert registry 动态扩张。Host 本机可按 §25 第 7 项为第三方插件追加精确的一元调用，不能放行本机专属、账号、插件管理、桌面控制或通用文件系统接口。Harness 的目录列表可返回 `canCreateDirectory: true`。此时 Client 可单次调用 `directoryPicker/createDirectory`，传入 `{ args: { path, name } }`，在现有绝对父目录下创建一个未占用名称的子目录并返回绝对路径字符串。该操作不注册工作区，不自动重放。

Harness 0.2.3-alpha.4 的 `models/catalog`、`models/initializeDefaultModel`、
`desktopFiles/canOpen` 和 `desktopFiles/applications` 对应既有会话端点，仅接受 unary。
随包 Client 继续使用既有 wire 端点。Host 按本机 Harness 版本选择一个默认模型初始化端点，
写入只发送一次。`desktopFiles/open` 与 `workspace/archiveAllSessions` 仍由固定白名单拒绝。

`directoryPicker/list` 遇到只支持 Browser capability 的 Host
picker 时，可以退回 Plugin Host 本地只读目录枚举；`session/canOpenWorkspacePath` 可基于该
受限枚举返回 `true`，且仍只允许单层目录元数据。Client 的 Gateway target switch 必须让
`dynamicCordisRunner/*` 固定调用本地 Gateway，不得因选中远端 Host 而把本机 UI/runtime
装载请求转发到 Host。

原生自动化任务 UI 的 `schedule/list`、`schedule/catalog`、`schedule/history`、
`schedule/update` 与 `schedule/delete` 使用相同官方 carrier，支持列表、投递历史、修改与删除。
任务绑定、输入校验、更新冲突和持久化均由 Host 官方 Schedule service 处理，Remote 原样返回
业务结果；`schedule/changed` 复用官方 `$events` 通道。创建任务仍通过会话中的官方
`schedule_create` 工具，不开放不存在的 Remote `schedule/create` 或按 namespace 放开其他方法。Client 的本机 HTTP
dispatcher 将远程 RPC 拒绝与传输错误封装为官方 `{ ok: false, error }`，保留 request 的
`rpcId`，不得回落到本地服务或把预期拒绝变成裸 HTTP 500。

Harness `0.3.0-rc.4` 的阻塞提问携带 `timeout.id`。客户端以 `{ agentId, id }` 订阅 `userQuestions/watchTimeout`（stream），收到 `remainingMs` 后显示倒计时。用户主动交互才调用 `userQuestions/holdTimeout`（call），以返回 true 或流中的 `held: true` 为准。只观察不暂停，断线不重放，结算仍由原 `$events` 问答处理。旧 `wait.callId` 流程不变。

Computer Use 仅增加 `cuaAccess/sessionApps`（stream）和 `cuaAccess/sessionAppIcon`、`cuaAccess/previewAvailable`、`cuaAccess/animationsAvailable`（call）。可用性查询不传输屏幕内容。应用和系统输入授权覆盖整个会话或更久，Host 对这两种提问通过 `$events/result` 返回 `next`，由本机处理。禁止通过额外白名单扩展 `cuaAccess` 或 `appCast`。

Harness `0.2.1` 增加固定官方端点 `userQuestions/answer`（call）、`userQuestions/attachWait`（stream）与可选 `claudeCodeMods/pressBand`（call）、`claudeCodeMods/watchBand`（stream）。它们复用现有加密 carrier，不增加 Remote namespace。问答使用 Gateway 验证的 `agentId`、`callId`；Mods 使用 `agentId`、`generation` 和 `actionId`，所有业务校验由官方 Gateway/service 执行。禁止按 namespace 放开其他方法。

限时问答事件保留官方 `wait.callId` 与 `wait.timed`；Client 先打开 `attachWait`，根据 Host 返回的 `remainingMs` 计时，窗口内回答沿用 `$events/result`，到期回传具备 `name: UserQuestionError`、`code: ASK_TIMED_OUT` 的拒绝结果。断线释放 claim 并取消本地计时，禁止重放回复。只有 Host 的 `userQuestions.active` projection 标记 `continued` 后，才可调用 `answer` 补答；`answer` 接受回复仅表示已排队，Client 不将其提前标记为已回答；`settled` 确认问题已结束。投影序号落后时不得恢复旧问题。上一版 RC 没有 `wait.timed` 的问答保持旧事件流程。

当前兼容维护目标为 Typert Session V3 `0.2.x`；前述 ApiProxy 章节仅保留历史线协议，当前 Host 不再实现其路由，Plugin Client 与 Android 不再连接该 carrier。

#### Host 设置与 credential 边界

Host 设置平面允许已认证且通过本地 identity 固定的 Remote peer 配置 Host 当前注册的设置分区，必须满足以下作用域约束，否则在 Bridge 边界 fail closed：

- `settings/update/replace/mutate` 的目标命名空间必须存在于 Host 原生 `settings/describe` 实时返回的目录中（未注册或目录不可用即拒绝）；`patch`/`section`/`ops` 序列化后不得超过 64 KiB，`ops` 最多 64 条，`path` 最多 8 段且每段不超过 64 字节，`ns` 不超过 128 字节。
- `settings/describe` 返回原生 seam 当前注册的全部命名空间及其已经过原生 secret redaction 的值；Bridge 必须强制把 `hasDocument` 设为 `false`。写入仍可携带 `expectedRevision`，冲突语义由原生 seam 决定。
- `credentials/describe/set/unset` 沿用 Harness 官方的全局 credential-reference 语义。引用名称必须是 POSIX 环境变量形态（`^[A-Za-z_][A-Za-z0-9_]*$`，最长 128 字节），`set` 的 value 最长 8 KiB。credential 值只允许在 `credentials/set` 入站方向出现，不得写入日志、不得出现在任何响应里。
- `llm/discoverModels` 只允许探测 HTTPS 端点（localhost 允许 HTTP），禁止 URL 内嵌凭据和 fragment；`baseURL` 最长 2048 字节，`apiKey` 最长 8 KiB，且仅作草稿探测，Host 不存储、不返回该 key。Bridge 必须把所有探测失败折叠为固定的 `model-discovery-failed` 文案和不含 endpoint/key 的安全 details，不得透传 adapter 错误消息。
- `settings/openDocument`、native path open/picker 和任意文件访问仍然禁止；工作区创建仅按上述固定 workspace/create 边界执行。设置写入不允许命中实时注册目录以外的命名空间；credential 引用、设置 payload 和模型发现端点必须继续满足上述边界。

#### `harness.remote.stream.open` / `harness.remote.stream.close`

Open Params：`{ "streamId", "endpoint", "payload" }`；Close Params：`{ "streamId" }`。
`endpoint` 可为 allowlisted stream Remote（例如 `workspace/follow`、`session/follow`、
`session/control`）或 `$events`。每个 authenticated connection 最多 64 条 Harness Remote stream；
stream id、取消和断开清理均按 `connectionId` 隔离。

DSH 0.4 移除了 `session/page`。桌面端远程分页沿用 `session/page`，0.4 Host 将同一请求交给 `session/events`，保留地址、分页边界与返回游标。仅当旧分页接口返回 `gateway/invocation-unavailable` 时才尝试别名。恢复待处理队列的 `session/resumeQueue` 仅允许单次调用，禁止重放。

`session/follow` 与 `session/page` 复用官方 `SessionAddress`：仅 catalog 明确标记
`origin: 'subagent'` 的会话使用 `{ kind: 'subagent', parentSessionId, childSessionId, mode }`；
普通会话和 fork 会话使用 `{ kind: 'session', sessionId }`。`parentSessionId` 也表示 fork
来源，不能单独作为 subagent 判据；Host 的 origin/parent 校验失败不得通过地址降级绕过。

Host 对每个 item 发送 `harness.remote.frame`：

```json
{ "streamId": "...", "hasValue": true, "value": {} }
```

`value` 可省略，此时 `hasValue: true` 表示官方 stream 实际产生了一个 `undefined` item，
不能把它解释成流结束。终止通过 `harness.remote.stream.closed` 单独发送，reason 为
`cancelled|completed|failed|peer-disconnected`；`failed` 可携带 Gateway 归一化后的
`failure: { code, message, details }`。

支持 `harness.remote.stream.transfer.v1` 的 Host 允许 Client 在 open 中显式附加
`transferFrames: true`。Client 必须先通过 `harness.transport.describe` 确认该能力；
旧 Host 不接收该字段，未选择此能力的 Client 继续收到原有 inline 帧。
选中后，超过 4 MiB secure-message 上限的单个 item 使用以下描述帧，不能同时含 `value`：

```json
{ "streamId": "...", "hasValue": true, "transfer": {
  "kind": "chunked", "transferId": "018f4321-1234-7123-8123-123456789abc", "totalBytes": 6000000, "totalChunks": 12
} }
```

`harness.remote.transfer.read/close` 按既有 512 KiB 分块规则读取并释放该输出 transfer；
拼回的 UTF-8 JSON 是完整原帧 `{ streamId, hasValue: true, value? }`，禁止嵌套 transfer，
必须核对 streamId、总大小、块数、逐块序号/字节数及 canonical base64。单项最多 288 MiB，
与 unary response 共用每连接最多两个输出 transfer 的限额。Host 在 Client 完成读取并
close 前暂停该 source，后续 delta 和 closed 不能越过它；Client 按序重组后才交给原生 UI。
Client 的 256 项/4 MiB 等待队列只存小描述，同一 stream 同时只重组一项；不截断消息、
工具结果或游标，不修改 SessionStore。取消、断线、提前 close、乱序读取及 2 分钟 idle
均终止该 stream 并释放 transfer；失败不重放 prompt 或其他操作。

当前 Desktop Plugin 已实现此可选能力。其他 Client 未显式启用时沿用原协议；此扩展
不要求 Server 变更，也不提高单条加密消息或 Relay 帧上限。

`$events` 是官方 alpha Gateway 的 Host-to-Client Cordis event stream。Client 对 waterfall
事件的结果必须经 allowlisted `$events/result` unary endpoint 返回原 Host；Plugin 不创造
permission id、decision enum 或额外响应状态机。

#### `harness.remote.compaction.*`（异步压缩）

`remote.compaction.async.v1` 是 Remote 自有契约，不改变 Harness `commands/execute` 的语义：
官方 `/compact` handler 会等待 `compactNow()` 完成，本地慢后端（例如 prefill 约 1k tok/s、
上下文 500K）单次压缩需要数分钟，任何单条 RPC deadline 都不应成为压缩的实际期限。

- `harness.remote.compaction.submit`，Params `{ sessionId, requestId, budgetMs? }`，Result
  `{ operationId, state }`。Host 登记后立即返回 `accepted`；相同 `requestId` 在
  `(deviceId, sessionId)` 范围内幂等去重，响应丢失后重试不会重复执行。Host 后台继续调用
  固定命令 `/compact`。
- `harness.remote.compaction.status`，Params `{ sessionId, operationId }`，Result
  `{ operationId, sessionId, state, acceptedAt?, startedAt?, finishedAt?, message? }`，
  `state` 为 `accepted|running|cancelling|succeeded|failed|cancelled|interrupted|unconfirmed`。
- `harness.remote.compaction.cancel`，Params 与 status 相同。Harness 的
  `commands/execute` 经 `withAbort()` 在 signal 中止后立即停止等待 handler，而 handler
  可能仍在压缩、持锁并持久化；因此“命令调用已返回”不等于“压缩已收尾”。Host 在取消后
  先返回 `cancelling`，再结合 Session 日志中的 `command/run` 与
  `compaction/end`（同一 `sourceCommandId`）确认收尾：确认失败则返回 `cancelled`；
  确认成功提交（`compaction/end` 无 error）但取消期间已无法观察持久化结果时返回
  `unconfirmed`。后台命令已明确成功则保留 `succeeded`。若命令已结束等待、handler 仍可能运行，Host 在确认宽限期内保持 `cancelling`。宽限期默认为 2 分钟且不超过任务预算，到期仍无法确认则以 `unconfirmed` 结束。预算超时走相同的确认流程，已确认失败返回 `failed`。Client 可按原 operationId 查询，不得自动重提。
- 执行归属 Host runtime，不随提交连接关闭而中止；断线只停止观察，重连后可用同一
  `operationId` 继续查询。Host 重启后未知 id 返回 `interrupted`，不自动重放，也不伪造成功。
- `budgetMs` 是压缩任务自身预算（默认 30 分钟，线上参数只接受 60000–7200000 的整数毫秒值），与提交/查询 RPC 的
  超时分离。终态以 Host 后台 `commands/execute` 的结算为准；仅看到 `compaction/end`
  不能判定成功，后续保存失败必须报告为 `failed`。
- 本契约只覆盖 `/compact`。其他命令、插件清单校验、提醒创建等继续使用现有 RPC 超时策略；
  Host 不开放任意后台命令。未声明该能力的旧 Host 保持原 `commands/execute` 行为。
- 同一 Session 同时只接纳一个未结束的压缩操作（新的 `requestId` 在旧操作结束前返回
  `AGENT_BUSY`）；Host 最多跟踪 32 个操作，超出返回可重试的 `RATE_LIMITED`。终态在内存
  保留 10 分钟用于查询与去重；过期后的未知 `operationId` 不证明原压缩失败，也不会被自动重放。
- 产品客户端（Android）在提交前持久化 `requestId`、收到响应后持久化 `operationId`，按
  Host 设备与会话隔离；提交响应丢失时用同一 `requestId` 重试，重连后只查询原操作。
  观察失败返回“暂时无法确认状态”，不得当作压缩失败或再次提交。

#### `harness.remote.transfer.*`

`harness.remote.transfer.v1` 是 `harness.remote.call` 的有界分块封装。操作为 open / chunk / commit / read / close，使用 512 KiB chunk、
288 MiB 总大小、严格有序/恰好一次、canonical base64、每连接输入/输出各两个 transfer 和
2 分钟 idle 清理。重组后的 JSON 必须仍是
`{ endpoint, payload }`，并再次经过同一固定 endpoint allowlist；它不能绕过 Gateway 或
扩展可调用业务面。Host 执行端点后才检查响应大小。直接调用收到 `RESPONSE_TOO_LARGE` 时，Client 仅可对明确列为可重放的只读端点通过分块路径重试一次。写操作、命令、审批和未知端点必须返回原错误，避免重复执行。其他错误不得触发隐式重试。

输入 open 为 `{transferId,totalBytes,totalChunks}`，chunk 为 `{transferId,index,data}`，commit 为 `{transferId}`；大响应返回 `{kind:"chunked",transferId,totalBytes,totalChunks}`，由 `{transferId,index}` 按序 read，最后 close。chunk 解码后最多 512 KiB；重复 ID、乱序、非规范编码、长度不符或跨连接句柄均拒绝，断线清理该连接全部 transfer。

#### `workspace.read.binary.v1`

桌面 Client 仅在加密连接的 `harness.transport.describe` 返回此能力时，才对无 range 的
`workspaceFiles/readBytes` 使用以下路径。Host 在 Harness 0.2.2 及以上公开此能力。
缺少能力时沿用 `harness.remote.call` 和原有 Base64 分块回退。旧 Client 调用新 Host 的原有
RPC 时仍收到原有格式。显式字节窗口继续使用原有 RPC。

- `workspace.read.binary.open` 接收 `{payload:{args}}`，通过相同的已认证
  `workspaceFiles/readBytes` 入口验证会话和路径。桌面整文件读取沿用当前连接的上传额度，
  同时受 Harness 整文件能力约束。普通 Relay/TURN 与未知路径默认最多 20 MiB，会员 Relay/TURN
  与 LAN/P2P 直连最多 32 MiB；Server 下发 `maxUploadBytes` 时，Relay/TURN 与未知路径的读取额度
  以该值为准，但 `workspace.read.binary.open` 的整文件读取仍不超过
  `MAX_COMPLETE_WORKSPACE_READ_BYTES`（32 MiB）。原有 Base64 整文件读取同样校验额度。成功返回
  `{kind:"chunked",transferId,totalBytes,totalChunks,metadata}`，元数据保留原响应值的其他字段。
  空文件和 Gateway 业务错误返回 `{kind:"inline",response}`。
- `workspace.read.binary.chunk` 接收 `{transferId,index}`，索引从 0 开始。响应携带
  `kind:"workspace.binary.chunk"`、匹配的 ID 和索引，以及最多 512 KiB 原始字节。
  句柄绑定当前连接，沿用现有输出 transfer 数量上限与 idle 回收。逐块读取时重查连接额度，
  额度降低且文件超限时释放句柄。必须按序读取，结束或失败后
  用 `harness.remote.transfer.close` 释放。Client 校验每块长度和顺序后还原 `Uint8Array`。
- 二进制响应编码为 8 字节前缀 `44 53 48 52 44 01 00 00`、4 字节大端 JSON 头长度、
  UTF-8 JSON 头和原始文件字节。JSON 头是去除 `result.data` 的普通 `rpc.response`，
  最多 4 KiB。原始负载至少 1 字节。共享编解码器允许已协商的原文件下载块最大 4 MiB，
  整图预览仍使用 512 KiB。整个响应仍由既有 Noise 加密和 48 KiB secure fragments
  承载。固定向量见 [binary-read.json](../packages/protocol/fixtures/protocol/v1/workspace/binary-read.json)。

#### `workspace.download.binary.v1`

支持该能力的桌面端和移动端可分块下载原文件，移动端也用它读取预览内容。它沿用
`workspaceFiles/stat` 和显式范围的 `workspaceFiles/readBytes` 权限，绕过整文件预览的
32 MiB 缓冲。普通 Relay/TURN 与未知路径默认最多 20 MiB，有效会员 Relay/TURN 默认最多 100 MiB；
Server 下发 `maxUploadBytes` 时以该值为准（不超过 1 GiB）。LAN/P2P 直连每个文件最多 1 GiB。
Host 不写入文件。

Codex 原文件下载和预览需同时声明 `workspace.download.binary.v1` 和 `workspace.download.codex.v1`。
Host 在原 Codex 线程授权范围内逐块读取二进制数据。缺少任一能力时移动端沿用显式范围的
`workspaceFiles/readBytes` Base64 响应。二进制传输失败不自动重开或切换协议。

- `workspace.download.open` 接收 `{sessionId,path}`，绑定当前加密连接和当时的文件标识，
  返回 `{transferId,totalBytes}`。Host 声明 `workspace.download.chunk.1m.v1` 时，Client 可传入
  `chunkBytes:1048576` 并验证 Host 在描述符中确认该值。未请求时使用 512 KiB，描述符维持原格式。
  LAN/P2P 在 Host 额外声明 `workspace.download.chunk.2m.v1` 时可请求 `chunkBytes:2097152`，
  同样要求描述符原样确认。只有 Host 声明 `workspace.download.chunk.4m.v1` 且本连接已成功协商
  `remote.secure.16m.v1` 时，直连客户端才可请求 `chunkBytes:4194304`。Host 将大块拆成最多
  1 MiB 的授权读取，逐次核对文件标识和范围。TURN/Relay 沿用原分块。每连接最多两个下载。空文件无需读块。
- Host 声明 `workspace.download.window.4.v1` 时，LAN/P2P 客户端可在 open 请求中增加
  `window:4`，描述符必须原样确认。未协商时保持单块串行。协商后客户端按递增索引
  连续请求最多四块（含等待写入的块，最多 16 MiB 原始数据），按序写完一块再补一块。
  离开直连时停止预取，排空后串行读取。Host 每个下载最多接受四个未完成读取，
  超窗拒绝，按序逐块访问网关，关闭或失败后丢弃排队请求。失败不重开下载。
- `workspace.download.chunk` 接收 `{transferId,index}`，顺序读取不超过已协商块大小的原始
  字节，使用同一二进制响应格式。Host 每块复核路径、文件版本、范围和当前传输额度，
  最后一块发出前再次查询文件版本。变更、额度不足或乱序时终止。完成、断线或
  `workspace.download.close` 都会释放句柄，空闲句柄按既有 transfer 超时回收。
- 额外声明 `workspace.download.office.v1` 后，Client 可在 open 增加 `office: "officeKit" | "officeToPdf"`。
  Host 使用相同会话和路径调用已授权的前台转换，核对源文件路径、版本和完整输出。
  描述符增加 `office: {absolutePath,version,generation,missingFonts}`，其中路径与版本对应源文件，
  `totalBytes` 和传输额度按 PDF 实际字节计算。数据只通过上述二进制块发送。
  每块复核源文件权限和版本，失败后禁止改走 JSON 重试。未指定 office 时只传原文件。
- 桌面端通过认证后的本机控制路由领取短时一次性票据，浏览器通过同源的附件响应保存文件。
  票据绑定当前 Remote 连接。浏览器取消时关闭远端下载，响应按 HTTP 背压逐块获取。


新版 DSH 0.1.6 的 `permissions` Session 投影仅保留 `currentValue`；选项通过官方
`permissionPresets/catalog`（`{ args: {} }`）读取，返回 `{ options: [{ value, name, description? }] }`。
Host 固定 allowlist 仅增加该只读 endpoint；预设切换继续使用官方 `commands/execute`。
旧版投影自带 `options` 时继续使用原选项。catalog 不可用时不得猜测选项或提升权限。

### Native sidebar: read-only files and Host-configurable terminal

Harness `0.1.6-alpha.2` 原生侧栏通过现有 `harness.remote.*` carrier 传输；不新增 Harness wire format。
移动端显式保存工作区原文件时按上述网络额度逐块写入，Office 转换后的 PDF 仅用于预览。离线阅读器的内存预算另计，PDF 最大 32 MiB，Office 转换源文件最大 50 MiB。旧 Host 未声明对应能力时保留范围读取或旧版转换响应，移动端仍校验当前网络额度。

固定只读 allowlist：`workspaceFiles/list|stat|read|readBytes|readAll|readRelated|changes`，以及
`officeKit/generation|render`、`officeToPdf/generation|render`。Host 官方 Session lookup、组合文件系统、分页与大小限制继续生效。
Remote Host 对所有原生 Harness 版本的 `workspaceFiles/list` / `workspaceFiles/changes` 统一以物理工作区为边界，仅转发解析到工作区内的规范路径（包括 Harness 0.2.3-alpha.3 起上游目录树可跟随外部链接的场景，以及旧版 Host 忽略非目录目标边界的场景）。原生 `workspaceFiles/read*`（含 `readRelated`）、`stat`
与非消息附件的 `officeKit/render` / `officeToPdf/render` 可读取会话工作区中的普通文件。POSIX Host 还允许按绝对路径读取 `/tmp` 中的文件（macOS 也接受 `/private/tmp`）。
原生 Harness、ACP 和 Codex 的文件只读权限独立于执行预设。Web 和 App 使用当前会话请求预览或下载，由 Host 校验授权。
已授权连接可按明确的绝对路径读取 Host 用户主目录中的普通文件。POSIX Host 也允许按绝对路径读取 `/mnt/data/` 下的普通文件；Windows Host 还允许按绝对路径读取非系统/非主目录数据盘（如 `D:\`、`E:\`）中的普通文件（系统盘与主目录所在盘仍限于用户主目录）。
工作区外的读取范围限于该主目录、上述 POSIX 临时目录、`/mnt/data/` 及 Windows 非系统数据盘，
拒绝隐藏路径、系统和应用数据目录（含 Windows 数据盘顶层系统/程序/回收站目录）、常见凭据和密钥、受保护存储及符号链接。目录列表、变更订阅、写入和终端仍受原工作区约束。
Host 在每次文件读取和原文件下载分块时重新校验会话、工作区和路径。各入口沿用原有大小限制。
路径包含性以 `realpath` 后的规范根目录计算。当 Host 尚未迁移或已迁移包名时，桥接层仅在收到 `gateway/invocation-unavailable` 时在 `officeKit/*` 与 `officeToPdf/*` 之间做只读回退。拒绝结果可在
`rpc.error.details.reason` 中携带稳定的安全分类（`scope-missing`、`authority-unavailable`、`root-invalid`、
`outside-root`、`symlink`、`not-regular-file`、`not-found`、`too-large`、`io`），不得包含路径、文件名、
文件正文或原始文件系统错误。
桌面端点击已提交用户消息中的上传附件时，侧栏以会话 ID、附件摘要 ID 和文件名定位原件。
Host 仅接受同一加密连接上通过官方 `session/follow`、`session/page` 或 `session/events` 交付给该会话的结构化附件引用，
再通过 Host 附件服务定位原件并复用只读文件预览。浏览器提交的本机路径和消息正文中的路径均不能授予附件访问权限。
附件引用索引随连接回收。该预览沿用现有 Typert 请求与文件大小限制。

对 `codex:<threadId>` scope，Host 使用 CodeX thread 当前 `cwd` 作为独立根目录，并与 ACP 会话一样允许显式读取 POSIX `/tmp/` 和 `/mnt/data/` 内的普通文件；
该映射不改变 Harness Session 的既有工作区权限。CodeX 终端同样按 thread 建立独立 context。
ACP 和 Codex 通过当前连接及会话归属校验后，适用上述只读规则。预览无需恢复线程或切换执行预设。

Codex `dsh/sessionHistory` 的 `permissionPreset` 为当前已确认的权限，未知时为 `null`。
此时可附带 `lastConfirmedPermissionPreset`（`workspace-write` 或 `danger-full-access`）。打开对话时客户端可请求
`thread/resume {threadId, restoreLastConfirmed: true}`，不能同时传 model 或 permissionPreset。
Host 仅在已卸载且无活动任务、写入者或待审批时使用自身保存的记录恢复，以 App Server 回执为准。
历史值不得作为当前权限或下一轮参数。旧 Host 可省略这些字段或拒绝恢复请求，客户端仍可浏览历史。

`terminal.enabled` 默认 true。Host 本地开关切换即保存并更新拦截，在后续加密 capability 探测中宣告 `harness.terminal.v1`。
只允许 unary `terminal/environment|shells|list|create|write|resize|rename|close` 与 stream
`terminal/follow|retain`；不允许 wildcard、exec、spawn 或改变官方终端语义。
Harness 从 `0.2.1-alpha.3` 起将原生输入改为 `terminal/attach` 双向流，RC.1 沿用此契约。
本仓库不增加通用 uplink RPC：Desktop 在本地将原生 attach 转成既有 follow/write/resize，
Host 在通过终端策略后将 Harness follow 转成官方 attach；CodeX/ACP 保留各自终端域。
Desktop 原生 write 帧可附带布尔值 `typed`，转成加密 write RPC 时只转发输入数据。
每个 attachment 的输入 sequence 从 1 递增，Host ack 后才完成 write/resize；拒绝、取消或
断线不能确认或重放输入。Host 每 attachment 至多 32 个待确认输入，队列上限 64 项/256 KiB；
原生客户端侧输出缓冲最多 256 项/4 MiB。状态快照按官方 writable 映射既有 controllerId。
旧 Host 与 CodeX/ACP 的终端环境在本地补充 `maxBufferedBytes=262144`，不扩展 Host 权限。

关闭时，任何终端调用都返回 `TERMINAL_DISABLED`，提示用户在 Host 本地开启开关后重试。
这个提示不能用于一般登录/连接失败。开关是对受信任 Remote 设备的 Shell 授权，不是 Agent 审批：
终端继承 Host 执行环境系统用户权限，cwd 不是 filesystem sandbox。

Host 生命周期内记录 `(sessionId, terminalId) -> authenticated deviceId`，最多 256 个归属记录；
Client 不能接管本地创建或其它设备的终端。list 仅返回本设备归属；write/resize 还必须命中当前连接
建立的 attachment。断开结束 follow/retain，不重放 write；重新连接通过官方快照恢复已保留的终端。
进程回收遵循上游保留/空闲策略，Host 重启不恢复进程。终端关闭成功移除归属。

Host 访问设置禁止由 Remote `settings/update|replace|mutate` 修改（命名空间
`ds-harness-remote`、`dsh-remote`，包括 legacy ApiProxy）；只能通过 Host 本地设置入口修改。
加密发送串行化，队列最多 8 MiB / 256 消息；Relay 等待 WebSocket 缓冲回落至 512 KiB，
缓冲量连续 15 秒没有降到新低或总等待超过 30 秒时关闭通道。Client stream 队列最多 4 MiB / 256 帧，超限终止流并要求恢复。
这些上限不保证终端每一行输出都可保留；恢复使用上游有界屏幕快照。

### Restricted loopback preview

Capability `loopback.http-ws.v1`，唯一方法 `loopback.call`，schema 和共享类型在
`packages/protocol/src/loopback.ts`。所有请求必须经已有 membership + trusted identity + Noise 通道。
Host `loopback.ports` 是本地配置的端口白名单，默认空，最多 16 个，范围 1024–65535；在 Host 本地保存后立即生效，无需重启。
撤销端口时 Host 必须关闭所有连接中该端口已有的 HTTP/WebSocket 句柄，包括等待响应或握手的请求，
结束挂起的读取并丢弃该句柄缓存的数据；仍被允许的端口不受影响。重新允许端口后必须新建句柄，不能恢复已撤销的句柄。
目标固定 IPv4 `127.0.0.1`，不接受 hostname、URL、DNS、CONNECT、TLS 或任意 TCP 通道。
请求 HTTP body 允许 POST/PUT 等开发服务操作；这不是只读文件通道，授权端口意味着允许与该服务交互。

请求为以下严格对象：

- `{op:"describe"}` → `{ports:number[]}`。
- `{op:"http.open", id:UUID, port, path, method, headers:[name,value][], body?:base64}` → `{status,headers}`。
- `{op:"http.read", id}` → `{data:base64,done:boolean}`，按需读取最多 64 KiB，一次仅一个在途 read。
- `{op:"ws.open", id, port, path, headers, protocols:string[]}` → `{protocol:string}`。
- `{op:"ws.send", id, data:base64, binary:boolean}` → `{sent:true}`；按顺序发送，不重放。
- `{op:"ws.read", id}` → `{messages:[{data,binary}],closed:boolean}`，最多等待 20 秒；仅一个在途 read。
- `{op:"close", id}` → `{closed:true}`，幂等清理 HTTP/WS handle。

handle 按加密连接隔离；最多 16 个。HTTP 头等待 20 秒，请求体最大 1 MiB，响应最多 64 MiB；
WS 单消息最大 256 KiB、待消费队列最大 1 MiB / 256 消息。60 秒没有 RPC 活动回收 handle；
断线清理全部 handle。禁止 Host 自动跟随 HTTP 或 WS 重定向；不记录 headers/body/URL 查询内容。

Client Plugin 在本机 `127.0.0.1` 的随机端口创建代理，每个 Host 端口使用独立随机
`dsh-<192-bit secret>.localhost` origin。必须验证完整 Host 与有值的 Origin，拒绝 service worker 注册，
移除 hop-by-hop headers、Cookie Domain 和跨 origin 重定向。上游 Origin 按已授权目标重写，
HTTP 请求/响应和 WS 消息在端到端加密通道中传输，Relay 只处理密文。
浏览器→本机代理与 Host→loopback 服务是本机 HTTP/WS，不宣称这两段是 TLS。

第一版入口是 Desktop / 浏览器连接本机 Harness 时的 Remote Header「预览服务」，输入授权端口后
打开原生 Browser tab；相对资源路径与使用当前 origin 的 HMR WebSocket 可正常转发。
硬编码远端 localhost 地址、外部重定向、HTTPS upstream、远程 Web preview gateway、Android
预览 UI 不在本版范围。浏览器必须支持 `.localhost` 的 loopback 解析；预览域名是临时访问凭据，
退出 Remote 或断线关闭监听器。普通公网网页仍由原生侧栏浏览器直接访问。

### Agent ACP domain

Agent ACP 是现有 Remote Plugin 内部的通用业务面（见 #65），不是第二个 Plugin，也不是
Codex 专用 API。Host 通过 `acp.enabled` 和 `acp.backends` 独立配置 Cursor / Antigravity / Pi
以及 OpenCode / Claude / Hermes / Kimi / Copilot adapter 的启用、command、args 与 cwd；旧 `cursor.enabled` / `cursor.binary` 仅兼容 Cursor。
`agent.acp.v1`、`agent.acp.transfer.v1` 与 `agent.acp.<backend>.v1` 表示启用且已实现的协议；
实际就绪状态见 `workspaceTypes.available`，后台初始化不得阻塞 Harness Remote。
现有 `harness.api.*` / `harness.remote.*` 和 `codex.app.*` 的线协议、路由与能力不受影响。

共享类型中保留的 `acp.initialize`、`acp.session.*` 方法和事件未在当前 Host 注册。
业务 RPC 包括 `agent.acp.call`、`agent.acp.respond`、`agent.acp.stream.{open,close}` 与 `agent.acp.transfer.{open,chunk,commit,read,close}`。事件为
`agent.acp.frame`、`agent.acp.stream.closed`、`agent.acp.catalog.changed`，所有 Client（包括 Web）使用同一独立 ACP 数据面。
`agent.acp.call` 不是通用代理；编译期 allowlist 含 `initialize`、`session/new`、`session/load`、
`session/fork`、`session/set_mode`、`session/prompt`、`session/cancel`，以及 Host 扩展
`dsh/directoryList`、`dsh/workspaceList`、`dsh/workspaceCreate`、`dsh/workspaceRename`、
`dsh/workspaceDelete`、`dsh/workspaceReorder`、`dsh/sessionList`、`dsh/sessionHistory`、
`dsh/sessionModels`、`dsh/selectModel`、`dsh/sessionModes`、`dsh/sessionCommands`、
`dsh/selectPermission`、`dsh/sessionStatus`、`dsh/sessionRename`、`dsh/sessionPin`、`dsh/sessionUnpin`、`dsh/sessionArchive`、
`dsh/toolCall`。这些 `dsh/` 名称是 ACP call 内的 Host 扩展，
不得通过 Harness ApiProxy / Typert 业务端点调用。

`dsh/sessionHistory` 是只读访问：已认证且受信任的同账号连接通过 backend、会话目录 authority
与真实 cwd 校验后，可以读取其他 Remote 连接正在使用的会话历史，包括活动回复期间；
读取不得取得或转移 live session owner。Pi / Claude / OpenCode 使用独立 history reader，
不向 live stream 重放历史。`session/load`、Prompt、cancel、模型切换、审批和工具的既有
归属与权限检查保持不变。若上游回放提供模型目录，响应可附带 `models`，其结构与
`dsh/sessionModels` 响应一致；若上游回放提供 `usage_update`，响应可附带 `contextUsage: { used, size }`。
主交互进程在后端宣告 `sessionCapabilities.resume` 时可内部改用 `session/resume` 恢复会话（不重放历史），
独立历史 reader 仍始终调用 `session/load`；`AntigravityNativeAcpClient` 采用延迟鉴权确认（`deferAuthConfirmation`），
在真实会话调用成功或返回鉴权错误前保持 `authStatus: "unknown"`。
Host 声明 `agent.acp.fork.message.v1` 时，`session/fork` 支持可选参数 `messageId`（1–256 字符非空且不含 `\r\n\0`）：
`antigravity` 后端将其映射为上游 `_meta.jetbrains.air.fork.messageId` 精确按轮次分叉；不支持的后端收到 `messageId`
时必须 fail-closed 返回 `METHOD_NOT_ALLOWED`，不得静默退回整会话分叉。

OpenCode 原生归档要求 `agent.acp.opencode.archive.v1`，仅在已就绪的适配器有私有原生 API 时通告。`dsh/sessionArchive` 的严格参数
为 `{ backend: "opencode", sessionId: nativeId }`，不接受 Client cwd、URL 或附加 payload。
Host 按 CLI 帮助中的参数能力决定是否启动私有 HTTP listener；不支持网络参数的 ACP
构建仍可通过 stdio 提供会话列表、历史和对话。此时归档返回 `OPENCODE_ARCHIVE_UNAVAILABLE`，
目录使用原生 ACP 列表，不请求不存在的 HTTP listener，也不伪造归档状态。
Host 以可信 catalog / realpath 和原生返回的 ID/目录确认会话归属，只调用同一 ACP 进程的
认证 loopback 原生 HTTP GET / PATCH，将 `time.archived` 设为当前时间。原生确认后返回
`{ backend: "opencode", sessionId: nativeId, archived: true }`，并向当前认证 ACP peers 发布
`agent.acp.catalog.changed`，data 同响应。事件用于目录更新，不表示 turn 完成，不断线重放。
原生列表逐项核对归档状态，默认目录隐藏归档项，但保留其可信 cwd 以读取历史；分页遍历后再
应用 limit。无 Host 归档索引、不写 DSH 持久化、不删除会话，不提供 unarchive 或已归档查询。

加载、Prompt 准备/执行、模型写入、待审批与归档互斥；冲突返回 `ACP_SESSION_BUSY`。
归档后写操作返回 `ACP_SESSION_ARCHIVED`；只读历史仍不要求 live owner。空闲会话允许其他
受信任同账号连接归档。原生失败或响应未确认返回 `OPENCODE_ARCHIVE_UNAVAILABLE`，后端
关闭或替换不能返回迟到成功。Desktop/Android 在成功确认后更新内存，失败保留原状态。
其他 ACP 后端无此能力，禁止仅移除本地投影并返回归档成功。具体进程隔离与验证边界见
[OpenCode 原生归档设计](acp-remote.md#opencode-与原生归档)。

Client 侧 `initialize` 由 Gateway 返回 backend-neutral 能力描述，不把 Cursor 私有 method 名暴露为公共面。AGY 的
`dsh/sessionList` 在指定有效工作目录时可异步预热该目录的一个空闲进程，不等待初始化、
不发送 prompt，也不注册客户端 Session；`session/new` 才领取预热进程。AGY 摘要数据库
中零步数且无标题的记录若已有持久化 transcript，历史发现应按数据库中的工作区归属
恢复该会话；没有 transcript 的空闲预热进程不显示为历史会话。Remote 在 AGY 回复完成
和历史重新发现时读取持久化标题，并以有序 title projection 更新已有会话；AGY 标题
为空时使用 transcript 中首条用户消息的摘要，不修改 AGY 数据库。`session/new`
强制 `mcpServers: []`，cwd 必须经 `realpath` 确认为 Host 上已存在的绝对目录。Cursor Prompt
仅允许文本块；AGY 还允许 `{ type: "image", mimeType, data }`（canonical base64、PNG/JPEG/WebP/GIF，
每张最多 8 MiB，每次最多 4 张）。`session/prompt.backend` 可显式指定后端，必须与已有会话后端
一致，图片不能转发到 Cursor。图片 Prompt 和含图片的 History 使用已有 ACP transfer 分块通道。
Host 在 tmp 专用私有缓存按会话哈希目录和随机文件名保存图片，
总量上限 512 MiB，拒绝越界和 symlink；24 小时后在后续上传时清理，系统也可能提前清理 tmp。
AGY 1.3.0 的 stream-json 不接受 image block，Host 将缓存目录加入 AGY `--add-dir`，
用 text 内的受限引用让其 `view_file` 读取图片。缓存目录不作为 Workspace 暴露。
Remote 将图片投影到原生 user/message 与 session/attachment，仅返回所属 Session 引用的图片；
历史从该 AGY transcript 的引用恢复仍有效的附件，用户文案移除内部缓存引用。
非工具 `agent.acp.frame` 可附带 Host 生成的 `replayed: true`（离线缓冲回放）与 `hostTurnActive: boolean`（投递时 Host 是否持有进行中的 Prompt）。外部客户端驱动的回合可能没有 Host Prompt，故 `false` 仅提示静默后只读核对历史，不能直接判定回合结束。旧 Host 缺省时沿用原有行为。客户端按订阅代次隔离回调，不跨订阅复用事件序号或重发输入。

#### ACP 与 CodeX 实时回复图片分片

当带内联图片的通知超过协商的单消息上限时，Host 可以在原 `agent.acp.frame` 或 `codex.app.frame` 事件的 data 中附加 `imageFragment: { id, index, count, method }`。仅允许 ACP `session/update` 的助手消息和工具输出，以及 CodeX `item/started`、`item/completed`、`turn/completed`。去掉图片 Base64 后的事件仍须符合单消息上限。普通事件、审批、请求和历史读取沿用原路径。

Host 为每个拆分通知生成独立 UUID，保留 streamId 和投递标记，按序发送 2 至 256 片。每片 `frame.method` 固定为 `dsh/imageFragment`，`frame.params` 是原 params 的 JSON 文本片段，完整事件逐片校验协商上限并经同一加密连接发送。Client 每个订阅只保留一组，限 48 Mi 个 UTF-16 码元、120 秒。仅在域、streamId、UUID、原 method、总片数一致且 index 从 0 连续到 count − 1 时解析并投递一次。缺片、乱序、过期或无效 JSON 丢弃，普通帧中止残留组装。旧版 Client 无法显示此类超限实时图片，可通过会话历史恢复。夹具见 `packages/protocol/fixtures/protocol/v1/acp/image-fragments.json`。

ACP transfer 不得接受 Client 提交的文件路径，不提供通用文件上传 RPC，也不写入项目目录。独立的工作区根目录上传仅通过 `workspace.upload.v1`，见 [Workspace upload](#workspace-upload)。权限类上游请求经 `agent.acp.respond` 回传，仅允许 `allow-once` / `reject-once` / `cancel`；禁止 `allow-always` 或其他持久授权。Host 按上游 `options[].kind` 的 `allow_once` / `reject_once` 映射本次请求真实 `optionId`（不可假设拒绝 ID 为 `reject-once`），仅接受唯一、有效的单次选项；`cancel` 取消待审批请求而不授权。权限回复不得附带任意 `result` 绕过映射。审批句柄绑定 Host 后端实例、会话与所有者连接，跨连接、重放、断线或重配后的旧句柄必须拒绝；无主或未知上游请求 fail closed，不向其他设备广播。Cursor 专属 plan/question 只保留明确的受限响应形状，不扩展通用 RPC。有序 `session/update` 与 `session/request_permission` 经 `agent.acp.frame` 下发；Host 生成的 requestHandle/sessionId/upstreamMethod 不得被上游字段覆盖。

Web / Desktop 可在 Client 内存中把 ACP Workspace / Session 投影到原生 Harness UI，
该投影不改变 Harness Host API，也不写入 DSH SessionStore、Workspace 数据库或日志。
客户端工作区发现与历史读取只调用 ACP 接口，不回退读取 Client 本机的 AGY 数据库或文件。
新工作区 ID 分别使用 `cursor:cwd:<encoded-path>` 和 `antigravity:cwd:<encoded-path>`；
工作区只接受所属后端前缀，不兼容旧 AGY 的 `cursor:cwd:` ID，也不接受无前缀路径作为 ID。既有 Session ID（Cursor `cursor:`、AGY `acp:`）
保持不变。`agent.acp.v1` 仅表示公共 ACP 数据面；Cursor 和 AGY 分别必须明确声明
`agent.acp.cursor.v1` 和 `agent.acp.antigravity.v1`。不提供早期 ACP
配置或工作区 ID 的迁移逻辑；该限制不表示 ACP 尚未实现或发布。
`dsh/sessionHistory` 使用有界 ACP transfer 读取含图片或大文本的响应；图片 Prompt 的
transfer commit 使用与普通 Prompt 相同的长超时，chunk 顺序、大小与连接归属校验不变。
Host 声明 `agent.acp.session.tools.v1` 后，Remote Tools 可将已发现的 ACP 工作区作为会话目标。仍须同时验证所选 backend 的 capability。
`dsh/sessionList` 接受可选 `offset`（0–100000），传入时返回当前目录页的 `items` 和 `hasMore`。
`dsh/sessionStatus` 接收显式 `backend`、原生 `sessionId` 与 `workspacePath`，根据 Host 已创建或从后端目录验证的会话根核对路径，再返回 `{ status }`（`idle`、`running`、`needs_user_input`）。查询不认领会话。
`session/prompt`、`session/cancel` 和 `dsh/sessionHistory` 可携带同样的 backend 和 workspacePath 约束。路径必须等于经 Host realpath 校验的会话根，历史读取兼容带后端前缀的 sessionId。Host 保留原连接归属、审批和中断边界，向上游发送前移除 workspacePath。ACP 工具使用原有 `session/new` 和文字 Prompt，一次操作使用一个本机内存去重的 operationId。

OpenCode 目录在没有置顶项时显式返回 `pinnedSessionIds: []`。OpenCode 历史中，只有可关联到真实终态的轮次才发出 `turn/end`，其余保留 `step/end`。会话当前运行状态以 `running` 为准。

Host 声明 `agent.acp.history.page.v1` 时，`dsh/sessionHistory` 支持可选分页参数 `beforeSeq`
（非负安全整数）与 `maxMessages`（`1..200`，默认 60）：Host 按最近可见消息与完整工具调用对
切片返回 `{ events, hasMore, oldestSeq? }`（省略分页参数时保持全量/有界尾部返回，兼容旧调用方）。
标准 ACP `session/load` 回放类后端统一使用 120s 超时与流式增量轮次折叠（软窗口 8 MiB / 10,000 条折叠事件，
单轮硬上限 16 MiB 或多模态后端 `antigravity`/`hermes`/`kimi` 48 MiB、20,000 折叠事件，原始流防线 256 MiB / 500,000 更新）；
多轮长会话按完整轮次 FIFO 保留最近对话，再由网关执行 `beforeSeq` / `maxMessages` 切片。
旧版 stream-json Antigravity 的 `dsh/sessionHistory` 分页直接下推至 `transcript.jsonl` 尾部反向分块扫描：
以确定性 `seq`（`lineOffset * 4 + subIndex`）与全局唯一 `turn` 定位 `beforeSeq`、按页懒加载当前页 `USER_INPUT` 图片，
仅在单行超 64 MiB 或单页超 `MAX_AGENT_ACP_TRANSFER_BYTES` 时 fail-closed 返回 `ACP_HISTORY_TOO_LARGE`。
切换会话时，Client 可用 `agent.acp.transfer.close` 取消本连接仍在处理的历史读取。
同一历史读取仍有其他请求等待时继续执行；最后一个等待者取消后跳过排队中的读取，
原生 Antigravity 已开始的读取则关闭其独立历史进程。关闭 transfer 不取消 Prompt。
History 显式后端及 Session 前缀必须与已绑定的后端一致；Cursor History 不读取 AGY transcript。

Pi 使用独立 `agent.acp.pi.v1`，工作区 ID 为 `pi:cwd:<encoded-path>`、展示 Session ID 为 `pi:<native-id>`。Pi 首版仅接收文字 Prompt，不因上游支持 image 而放宽 Remote 图片策略。Host 从 `pi-acp` 的标准 `session/list` 获取目录 authority，所有目录仍须 `realpath` 确认为真实目录；历史经独立 wrapper 的 `session/load` 通知恢复。活动 Session 的 wrapper 不与历史读取共享，Client 断线不取消正在运行的 Prompt。Pi 工具由本机 Pi 执行，默认无逐工具审批；Host Pi 扩展发出的 confirm 经上游 `session/request_permission` 使用同一单次审批契约，Remote 不自动安装扩展或虚构工具沙箱。Pi 目录/历史读取失败必须保留错误，不投影为成功的空结果。历史工具输出使用原生 `tool/result` 事件，并保留 bash terminal 输出及失败状态；`pi-acp@0.0.34` 未重放的原始 thinking、工具输入、消息 ID 和时间不能由 Remote 伪造，未知时间为 `0`，消息 ID 仅为稳定投影标识。后端前缀、归属和工具 scope 校验与其他 ACP 后端相同，不扩大 Harness/Codex API。

Pi 首次 Prompt 的可信 cwd / `session/load` 准备阶段也接受 `session/cancel`；已取消的准备任务不得再向上游提交 Prompt，原 Prompt call 最终返回 `{ accepted: false, stopReason: 'cancelled' }`。旧准备任务完成或失败不能释放后续新 turn 的 reservation，不向新 turn 发送迟到的旧 completion。已提交的 Prompt 仍由上游确认停止；断线不取消 Prompt。Client 投影须区分 `prompt_failed`、`stopReason: 'cancelled'`、`max_tokens` 与正常结束，不得把失败或中断改写为完成。

`session/prompt` 可选携带 `_meta['openandroidintelligence/clientRequestId']`（1–128 字符的非空控制字符安全字符串，Host 校验后剥离 `_meta`，不转发给上游适配器），受理后返回 `{ accepted: true, stopReason: 'in_progress', turnId }`。终态 `prompt_completed` / `prompt_failed` 帧携带 `turnId`，并仅向原发起连接（含同一连接的缓冲重放，绝不跨连接）回显 `clientRequestId`。`prompt_failed` 保留既有分类码 `code`，并在上游返回错误时附带经清理的 `error` 诊断详情（剥离凭据、主机路径、堆栈与隐藏提示词，UTF-8 JSON 预算不超过 32 KiB）。对已授权且当前连接有权访问（`dsh/sessionHistory` 按剥离前缀后的原生 `conversationId` 复核无其他连接独占且后端匹配）的 `agent.acp.call` 上游失败，Host 可在 `rpc.error.details.upstream` 中附带同等脱敏的上游诊断；Host 日志仍只记录安全错误码。

Cursor adapter 实现细节见 [ACP Remote](acp-remote.md)。

### Codex App Server domain

Codex 是现有 Remote Plugin 内部的可选独立业务领域，不是第二个 Plugin。Host 本机配置
`codex.enabled: true` 后，Plugin 才可使用配置的 `codex.binary` 启动 `codex app-server`。Plugin
与 App Server 只使用默认 stdio JSONL；App Server 不监听 Remote/公网端口。初始化与账户状态探测
成功后，Host 才宣告 `codex.appserver.v1` 与 `codex.appserver.transfer.v1`；Workspace authority 在
首次读取时按下述规则解析，空 `project/list` 不得让已经可用的 Codex domain 整体降级。
当 `codex.binary` 保持默认值时，macOS Host 可以优先发现 ChatGPT App 内置 Codex 后再回退到
`PATH`；用户显式配置的 binary 不得被替换或补充候选项。

Client Plugin 可在用户从 Remote 工作区选择器进入 CodeX 模式后，将已认证的 `codex.app.*`
carrier 包装成临时 Typert target。该 target 只在内存中把 CodeX 工作目录、
Thread、History/live frame 映射为 DSH 原生 Workspace/Session/Event，使原生 Conversation Renderer
和 Composer 可以消费；它不是新的线协议，也不得把虚拟记录写入 DSH SessionStore、Workspace
数据库或 Harness 日志。退出 CodeX 模式或连接关闭时必须销毁 target 和全部 stream。
Android Client 可在相同 capability 探测后直接消费该 `codex.app.*` carrier，并只在 Android 内存中
把 Workspace catalog、Thread 与 History/live frame 投影到已有 Workspace/Session/Chat 状态；不得据此
恢复冻结的旧 Android `sessions.*`/`session.*` RPC，也不得持久化第二份 CodeX 数据。

业务 RPC 固定为：

- `codex.app.call`、`codex.app.respond`；
- `codex.app.stream.open`、`codex.app.stream.close`；
- `codex.app.transfer.open|chunk|commit|read|close`。

`codex.app.call` envelope 为 `{ "method": string, "params": unknown }`，但它不是通用 JSON-RPC
代理。Host 编译期 allowlist 仅包含 `account/read`、`model/list`、`project/list`、`project/create`、`project/update`、`project/move`、`project/delete`、`thread/list`、
`thread/read`、`dsh/sessionHistory`、`dsh/directoryList`、`thread/start`、`thread/resume`、`thread/fork`、
`thread/compact/start`、`review/start`、`dsh/skills`、`thread/name/set`、`thread/goal/get|set|clear`、`thread/archive`、`thread/unarchive`、`thread/unsubscribe`、`turn/start`、
`turn/steer` 与 `turn/interrupt`，且每个 params 都必须通过严格 schema。`thread/delete`、
`thread/shellCommand`、`thread/inject_items`、`thread/rollback`、background terminal、
`command/*`、`process/*`、`config/*`、登录写接口和未显式列出的实验 API 一律返回 `METHOD_NOT_ALLOWED`。

Host 通过 `codex.commands.v1` 声明压缩、审查和技能查询能力。三种请求都只接受已授权的 `{ threadId }`。
压缩和审查复用启动 Turn 的审批、归属和并发检查，仅返回 `{ started: true }`，不代表操作已完成。
审查固定在当前线程检查未提交改动。技能查询由 Host 绑定工作目录，返回 `{ names: string[], truncated: boolean }`，最多 200 个已启用的技能名。

Host 通过 `codex.project.manage.v1` 声明项目管理能力。重命名仅接受 projectId 和 name，排序接受 projectId 和 beforeProjectId（null 表示末尾），移除仅接受 projectId。源项目和排序目标均须在 Host 可见项目列表内。

ACP 的 `dsh/sessionRename` 接收 backend、原生 sessionId 和 title（1–256 字符），返回 sessionId 和 title。Host 按后端持久化 Remote 显示名称，`dsh/sessionList` 在后续连接中返回保存的标题。

CodeX App Server 的 `project/list` 是虚拟 Workspace 的首选来源。只要它返回至少一个带绝对根目录的
有效项目，Client Plugin 与 Android Client 就只投影这些项目，`thread/list` 里不能归属到任一 project id
或 project root 的 Thread 不得返回为可见 Session。当 `project/list` 返回空列表、全部项目均无有效根
目录，或该方法不可用时，Host 才可把 App Server 自己通过 `thread/list` 返回的绝对 `cwd` 作为精确
Workspace authority；Client Plugin、Remote Web 与 Android Client 可为这些 `cwd` 生成只读后备
Workspace。不得从多个 `cwd` 推测或提升到共同父目录。没有绝对 `cwd` 的 Thread 在后备模式下不可见。

`project/create` 只允许 `{ name, roots: [{ path }], idempotencyKey }`：`name` 为 1..256 字符，
`idempotencyKey` 为 16..256 字符，且 `roots` 必须恰好包含一个 1..4096 字符的绝对目录。Host 必须在
调用 App Server 前对该路径执行 `resolve`、`realpath` 和目录类型校验，并把 canonical path 作为新增
project root。返回值只保留 project 的 `id`、`name`、绝对 `roots`、`position`、`createdAt` 与
`updatedAt`，不得转发 metadata。该操作会显式扩展后续的 Workspace authority，但不会创建目录、
写入 DSH Workspace 存储或开放任意 App Server method。

其它带 `threadId` 的调用必须先用只读 `thread/read(includeTurns:false)` 重新验证该 Thread 仍属于当前
Workspace authority；如果该只读验证因 App Server 当前状态临时失败，Host 最多只能用同一 authority
下的 `thread/list` 结果兜底。Remote 创建 Thread 时 Host 只能接受 `project/list` 暴露的项目根目录、
后备模式中 `thread/list` 已返回的绝对 `cwd`，或这些 authority 根目录经过词法路径与 `realpath` 双重
校验后仍位于根内的真实子目录。不得接受越过 authority 根的 Client 自报路径、`..` 跳转或符号链接
逃逸。`dsh/directoryList` 只供 CodeX 虚拟 Workspace 的原生新建会话流程浏览目录，Host 只能对上述
authority 根内的真实目录返回单层只读子目录元数据、面包屑和截断标记，不得返回文件内容、执行打开、
创建目录或把符号链接越界目标暴露为可选目录。虚拟 Session 的原生权限控件
只暴露 `workspace-write` 与 `danger-full-access` 两个固定 preset；Client 传 preset 名，Host 映射为
App Server 的审批与 sandbox 字段，不接受任意 sandbox、writable roots 或额外授权。默认
`workspace-write` 映射为 `approvalPolicy: "on-request"`、`sandbox: "workspace-write"` 和
`sandboxPolicy.type: "workspaceWrite"`；用户显式确认的 `danger-full-access` 映射为
`approvalPolicy: "never"`、`sandbox: "danger-full-access"` 和
`sandboxPolicy.type: "dangerFullAccess"`。`thread/start` 未带 preset 时使用 `workspace-write` 作为
Remote 新 Thread 的保守默认；已有 Thread 的 `thread/resume|fork` 与 `turn/start` 未带 preset 时，
Host 不注入审批或 sandbox 覆盖，让 App Server 继承该 Thread 已保存的默认值。只要 Client 显式提交
preset，Host 仍必须重新映射为 canonical 策略，不能接受 Client 提交的底层字段或 Thread 历史里的旧策略。
审批响应本身仍只允许单次 accept/decline/cancel，不提供 `allow_session`。

CodeX App Server 可把 `turn/start` 的部分配置覆盖作为同一 Thread 后续 turn 的默认值；Remote 可从
`thread/start|resume|fork` 响应或 `thread/settings/updated` 事件里的有效 `approvalPolicy` 与
`sandbox/sandboxPolicy` 反推上述两个固定 preset。`thread/list` / `thread/read` 的 `Thread` 元数据本身
不携带该设置。Android 和 iOS 只保存新对话默认权限，不再保存或回填单个 Thread 的旧权限。已有对话
以 Host 历史快照和实时设置为准，未确认时显示沿用 Host 设置。

Web 与 Desktop Remote 的审批控件按 Thread 回显 Host 已确认的 preset，不能把客户端默认值或
同工作区其它 Thread 的选择当成当前策略。`dsh/sessionHistory` 可附带
`permissionPreset: "workspace-write" | "danger-full-access" | null`：Host 只从成功的 App Server
响应、明确完成的设置更新和 `thread/settings/updated` 记录内存快照；不支持的策略组合、未知设置
以及 Host App Server 重启后返回 `null`，旧 Host 可省略该字段。纯查看不得调用 `thread/resume`。
Client 未获知策略时显示沿用 Host 设置，发送与 fork 默认省略 preset，避免缓存覆盖其它客户端的修改。
新 Thread 仍显式采用 `workspace-write`，不继承相邻 Thread 的 Full access。

显式 `thread/resume(permissionPreset)` 由 Host 优先调用官方 `thread/settings/update` 落实到
已加载的 Thread；未加载或旧 App Server 可回退到 resume，但返回策略不匹配时必须再次设置成功，
否则返回错误，不得假报切换成功。该内部调用只含固定映射后的审批、sandbox 和已允许的 model，
不扩大 Remote method allowlist。另一连接持有 active writer 时拒绝权限切换；成功后同步同 Thread
观察者，并在后续只读 History 中回显。

CodeX 虚拟 Session 接受文本，以及 Desktop Composer 从剪贴板或 Android 系统图片选择器产生的
PNG、JPEG、WebP、GIF 图片 Prompt。
Client 只能把原生 `{ type: "image", mediaType, data }` 转为 CodeX 领域的同形受限 input，并在存在
图片时使用 `codex.appserver.transfer.v1`；Host 必须验证 MIME、canonical base64、part 数量与
288 MiB envelope 上限，再转换为 App Server 的 `{ type: "image", url: "data:..." }`。禁止外部
URL、Host path、临时文件、attachment id 和其它 input 类型。由于不开放通用文件附件，Client 仍
隐藏 Composer 的“+”入口；Host 不能依赖 UI 隐藏作为安全边界。

每条认证连接拥有独立的 `streamId -> threadId` 订阅与 transfer 容器。一个 Thread 同时只允许
一个 connection 持有 active turn mutation lease。`codex.app.frame` 只发送给订阅该 Thread 的
connection；`codex.app.stream.closed` 结束对应虚拟 stream。命令执行和文件变更审批只路由给
active turn owner，并以 Host 生成的 opaque `requestHandle` 暴露。`codex.app.respond` 只接受
`accept|decline|cancel`，错误 connection、重复、过期或伪造 handle 必须 fail closed；断线时未决
审批自动 decline。`acceptForSession`、execpolicy amendment 和额外 permission grant 不得进入
Remote frame。

Host 在最后一个 Codex stream 关闭或所属 Peer 断开后，自动对空闲 Thread 发送
`thread/unsubscribe`。由当前连接 `thread/start` 创建且尚未开始首轮的 Thread 可能没有持久化记录，
关闭 stream 后仍保留，直到首轮开始、归档成功、创建方显式退订或断开连接。保留状态不授予访问权限。
连接断开只撤销 mutation lease，不代表上游 Turn 已结束；运行状态独立
保留，直到收到上游 `turn/completed` 或 terminal Thread status。未决审批同样阻止释放。
释放前通过 Host 内部的 `thread/goal/get` 确认 Goal，并跟踪 `thread/goal/updated|cleared`；
`active` Goal 跨 Turn 空闲期仍保留，完成、暂停、阻塞或预算/额度停止后还需等待当前 Turn 收尾。
查询失败或未知状态保守保留，后续释放请求可重新确认；明确不支持或禁用 Goal 的版本沿用普通释放。
内部读取不重放 Goal 或 Turn mutation。

Remote 通过 `thread/goal/get|set|clear` 访问 Host 已授权的 Thread。读取只传 `threadId`，
设置可传非空 `objective` 或 `status: "active" | "paused"`，设置和清除均须传 `origin: "user"`。
Host 向对应 Thread 的订阅者转发原生 `thread/goal/updated`（`{ threadId, goal }`）
和 `thread/goal/cleared`（`{ threadId }`），用于展示完整目标状态。

最新页 `dsh/sessionHistory` 可返回 `goalActive: boolean`。Host 向当前 Thread 的订阅者发送
`dsh/goalStatus` 帧（`{ threadId, goalActive }`），仅投影 Goal 是否处于 `active`。客户端据此在
自动续跑的轮次间隙保持会话运行状态，`activeTurnId` 仍只指向实际运行的 Turn。

Peer 断开还清理该连接曾经读取/加载/创建但尚未打开 stream 的 Thread；其他连接仍有订阅时不释放。
App Server 子进程使用 `-c thread_unload_delay_secs=0`，仅缩短该进程的原生空闲卸载延迟，不写用户配置。
`unsubscribed` 是退订确认，不是关闭确认：除 `notLoaded` 外，Host 等待 `thread/closed`，
同 Thread 的并发 stream open / RPC 在关闭确认后继续。五秒内未确认或退订失败时，后续操作
失败关闭，直到原生关闭通知或 App Server 重启；不重放 mutation、不删除锁文件、不终止其他 Thread。

`codex.appserver.transfer.v1` 使用独立的 512 KiB chunk、288 MiB 总上限、canonical base64，
承载大 History 响应和图片 Prompt request；它保持严格有序/恰好一次、每连接输入/输出各两个
transfer 和 2 分钟 idle 清理。重组后的内容必须再次
解析为 `codex.app.call` 并经过同一 allowlist / project-list policy，不能借分块扩权。

App Server 意外退出或 stdio 失效时，Host 立即撤回动态 capability、清空 active-turn lease 与审批
handle，并以 `failed` 结束全部旧 Codex stream。Host 按 `1s -> 2s -> 4s -> 8s -> 15s` 最多五次
重启 App Server；重启只重新执行 initialize/account probe，禁止重放任何 call/mutation。Desktop
Client 必须重新探测 capability，重新打开 stream，并以 Host 分页 `dsh/sessionHistory` 替换本地
baseline 后继续归并 live event；旧 Host 不支持分页扩展时才回退到 `thread/read(includeTurns:true)`。
Android Client 同样必须重新探测 capability、重开 stream，并以
Host 分页 `dsh/sessionHistory` 替换移动端 baseline；若分页基线包含仍在运行的 Turn，Host 必须保留
open step/turn 语义并返回顶层 `activeTurnId`，以便同一连接或同一设备的替换连接可以发起
`turn/interrupt`。任何一端都不得自动重放不确定的 mutation。

Desktop 打开 Thread 时使用 Host 分页 `dsh/sessionHistory` 建立持久化 baseline；Host 可通过
`thread/turns/list` / `thread/items/list` 读取，并兼容旧版 `thread/read(includeTurns:true)`。
读取失败（包括 busy、超时和异常分页响应）不得被转换为成功的空 baseline；真正为空的成功响应
仍可展示空会话。Desktop 重新进入 CodeX 工作区时，可在内存中按 Host／工作区记住上次成功打开的
Thread；仅当它仍属于该工作区的 Host catalog 时恢复，否则选择最近更新的 Thread。
该记忆不写入 Harness 持久化，退出账号清除，也不得用于重放任何写操作。Remote stream
只是 Host 侧的事件过滤器，不得因纯查看自动调用 `thread/resume`。用户明确继续发送前才
resume；如果 App Server 因 Thread 已在本进程加载而拒绝重复 resume，Host 可在已经完成
`thread/read` 归属校验后把该操作视为幂等成功。不确定结果的 turn、rename 或 archive 不自动重放。

当已通过 workspace authority、实时作用域与写租约归属校验的会话/Thread 级 `codex.app.call` 请求遭 App Server 拒绝（`CODEX_UPSTREAM_ERROR`）时，Host 可在 `rpc.error.details.upstream` 中附带经脱敏的诊断详情（剥离凭据、主机路径、堆栈与隐藏提示词，UTF-8 预算不超过 32 KiB）；`CODEX_THREAD_NOT_ALLOWED`、`CODEX_THREAD_BUSY`、`CODEX_TURN_OWNED`、`CODEX_GOALS_UNAVAILABLE`、`CODEX_THREAD_UNMATERIALIZED` 及非会话级请求均不得附带 `details.upstream`，日志仍只记录安全错误码。`thread/read(includeTurns:true)`、实时 `turn/completed`（及 `item/completed` 错误项）与 `dsh/sessionHistory` 在出站前均须统一脱敏上游失败信息并保留有限数值 `code`、`codex_error_info` 与 `codexErrorInfo`；非空 `turn.error` 全量脱敏后仍保证回退为非空 `{ message: 'CodeX turn failed.', code: 'codex-turn-failed' }`。当上游 `turn.id` 非空时，`dsh/sessionHistory` 的 `turn/start` 与 `turn/end` 可附带 `nativeTurnId`。

### Workspace upload

`workspace.upload.v1` 是将文件保存到**当前会话工作区根目录**的可选能力。四个 RPC
只在已认证的端到端加密业务通道内调用，Server 仅转发密文，不接收、暂存或解析文件。
该能力独立于 Harness / CodeX / ACP 的业务 carrier、图片 transfer 和只读文件预览。
消息继续使用原有 text/image 结构；本扩展不新增消息 `attachments` 字段或文件内容 part。

#### 能力协商与会话范围

建立 Noise 通道后，Client 必须通过 `harness.transport.describe` 确认
`capabilities` 包含 `workspace.upload.v1`，才能发起以下 RPC。该声明表示 Host 实现了
上传协议，不保证任意会话都有可写工作区。Host 按公开 `sessionId` 解析可信目录：

| 会话来源 | 公开 sessionId | Host 目录 authority |
| --- | --- | --- |
| Harness Session V3 | 原生 Session ID | 当前已认证官方 Peer 的 `session/list` 中，精确匹配可见会话的绝对 `cwd` |
| CodeX | `codex:<threadId>` | CodeX 领域验证过的 Thread workspace |
| Antigravity | `acp:<nativeSessionId>` | ACP 领域已记录的同一 backend/session 的可信 `cwd` |
| 其他已启用 ACP 后端（含 Cursor、Pi、OpenCode、Claude、Hermes、Kimi、Copilot） | 后端 ID 加 `:` 和原生会话 ID | ACP 领域已记录的同一 backend/session 的可信 `cwd` |

ACP 同时要求调用连接的 peer 仍有效、backend 可用、session owner 匹配；拥有者断开后，
按已有 ACP 规则重新取得会话归属。Harness 旧 carrier、未知或不可见会话、缺失绝对目录、
后端不可用时必须拒绝，不能回退到 Client 自报目录。Web 对旧 Host 或当前不支持的会话禁用入口。

#### RPC 参数与结果

所有 Params 都是严格对象，拒绝额外字段。`sessionId` 为 1–512 字符的公开会话 ID；
`uploadId` 是 Client 在发送 open **之前**生成的 UUID。上传句柄只在创建它的连接及
`sessionId` 内有效，不允许跨连接、跨会话复用，不支持跨连接续传。

| RPC | Params | Result |
| --- | --- | --- |
| `workspace.upload.open` | `{sessionId, uploadId, name, totalBytes}` | `{uploadId, chunkBytes}` |
| `workspace.upload.chunk` | `{sessionId, uploadId, offset, data}` | `{uploadId, receivedBytes}` |
| `workspace.upload.commit` | `{sessionId, uploadId}` | `{name, path, bytes}` |
| `workspace.upload.abort` | `{sessionId, uploadId}` | `{aborted:true}` |

- `open`：`totalBytes` 是非负整数：Host 验证当前连接为 LAN 或直接 P2P 时最大 1 GiB（1,073,741,824 bytes）；TURN、Relay 默认普通用户最大 20 MiB，有效会员最大 100 MiB；未知路径默认最大 20 MiB。Gateway 可在发给 Host 的 `connect.incoming` 中给出 `memberUploadExpiresAt`（Unix 毫秒）或 `maxUploadBytes`（字节，最大 1 GiB）。`maxUploadBytes` 存在时，Host 以该值覆盖 TURN/Relay/未知路径的默认分档，并通过 `workspace.upload.relay.max.<bytes>.v1` 声明给 Client；`memberUploadExpiresAt` 在该时间之前可声明 `workspace.upload.relay.100m.v1`，缺少该字段或已到期时按普通额度处理。两者同时存在时以 `maxUploadBytes` 为准。Host 在 open、chunk 和 commit 重新检查实际路径；回退至中继或会员到期后超过当前额度时拒绝并清理未提交数据。旧 Host 可保留 20 MiB 限额，Client 不得自动重传。`name` 是单个文件名，UTF-8 编码最多
  220 bytes；禁止 `/`、`\`、ASCII 控制字符、DEL、`<>:"|?*`、`.`、`..`、尾部点/空格、
  Windows 保留名，以及 Host 临时文件前缀 `.dsh-upload-`。不能传 `cwd`、目标目录或目标路径。
  未协商二进制扩展时，Host 返回 `chunkBytes: 65536`，表示后续每块**解码后**最多 64 KiB。
- `chunk`：`offset` 是从 0 开始的非负整数字节偏移，必须等于上一块确认后的
  `receivedBytes`。`data` 使用标准、规范的 Base64（含所需 padding），不使用 Base64URL；
  解码结果不得为空、不得超过 `chunkBytes`，累计不得超过 `totalBytes`。Host 顺序写入，
  返回累计接收字节数；Client 必须核对 `uploadId` 和 `receivedBytes`，不能跳块或重复追加。
  Client 应按文件切片编码，不能把完整文件一次展开为 Base64。
- `commit`：只有累计字节数等于 `totalBytes` 才能提交；零字节文件可直接 open → commit。
  Host flush 后原子发布，已有文件、目录或符号链接均不能覆盖。同名时依次尝试
  `name (1).ext` 等名称，最多 10,000 个候选；结果中的 `name` 是最终名称，
  `path` 必须严格等于 `./` 加最终 `name`，`bytes` 必须等于 `totalBytes`。
- `abort`：移除同一会话下尚未提交的上传；不存在或已提交时幂等返回 `{aborted:true}`，
  不删除已经发布的文件。活动句柄属于其他会话时返回 `UPLOAD_NOT_FOUND`，不影响原上传。

#### 可选二进制上传扩展

`workspace.upload.binary.v1` 是 `workspace.upload.v1` 的附加能力，仅在认证后的
`harness.transport.describe` 同时声明两者时启用。旧 Host 未声明时，Client 保持原有
open 参数和 64 KiB Base64 chunk；新 Host 对旧 Client 的参数及响应也完全保持原样。
不得通过发送 mutation 探测支持情况，或在传输失败后换格式重放数据。

Client 在 open 增加 `encoding: "binary-v1"`，Host 回显该字段并返回
`chunkBytes: 262144`。只有该上传句柄可以调用 `workspace.upload.chunk.binary`，其参数
仍为 `{sessionId, uploadId, offset, data}`，但 data 是原始 Uint8Array；响应仍为普通
JSON RPC 的 `{uploadId, receivedBytes}`。同一上传不能混用两种 chunk。Client 校验
句柄、累计确认偏移与 commit 的完整字节数；最多四块在途，确认后报告进度。

二进制 RPC 位于现有 Noise 加密层内，使用固定 12-byte 前缀：
`44 53 48 55 50 01 00 00`，随后四字节大端无符号 JSON header 长度。Header 是正常的
`rpc.request` envelope，但 params 不含 data；紧随其后的是原始 chunk 字节。仅允许
`workspace.upload.chunk.binary` 使用此格式，header 最多 4096 bytes，正文 1–262144
bytes；解码后仍通过现有 envelope 校验与 Host 上传授权。普通消息的 JSON 格式、Noise
suite、nonce 归属、分片、上传总额限制、目录归属检查及原子提交均不变。

例如上传原名 `report.txt` 的三个字节 `abc`，且目录中已有同名文件：

```text
workspace.upload.open
  Params: {"sessionId":"session-1","uploadId":"550e8400-e29b-41d4-a716-446655440000","name":"report.txt","totalBytes":3}
  Result: {"uploadId":"550e8400-e29b-41d4-a716-446655440000","chunkBytes":65536}
workspace.upload.chunk
  Params: {"sessionId":"session-1","uploadId":"550e8400-e29b-41d4-a716-446655440000","offset":0,"data":"YWJj"}
  Result: {"uploadId":"550e8400-e29b-41d4-a716-446655440000","receivedBytes":3}
workspace.upload.commit
  Params: {"sessionId":"session-1","uploadId":"550e8400-e29b-41d4-a716-446655440000"}
  Result: {"name":"report (1).txt","path":"./report (1).txt","bytes":3}
```

以上 Params/Result 仍使用 §16 的 `rpc.request` / `rpc.response` / `rpc.error` envelope，
每次调用各有独立 request ID；上传顺序由 `uploadId`、`offset` 和 Host 状态共同约束。

#### 可选 LAN TCP 下载扩展

Host 在认证后的 `harness.transport.describe` 中同时声明 `workspace.download.binary.v1`
和 `workspace.download.lan.v1` 时，Android 可为至少 1 MiB 的原文件申请独立数据通道。
Codex 仍需 `workspace.download.codex.v1`。转换后的 Office 文档不使用此通道。

1. Client 在原加密连接调用 `workspace.download.open` 并校验描述符。首块前调用
   `workspace.download.lan.open`，传入 `{sessionId,transferId,address}`。Host 只接受本连接、
   同一会话、未开始读块的有效下载。返回 `{sessionId,transferId,connectionId,url,expiresInMs}`。
2. 地址限制、握手和超时复用下节上传规则，上传与下载合计每连接最多两个临时监听。
   路径限定为 `/ds-harness-remote/download/<32-byte base64url ticket>`。
   独立 Noise IK 的 prologue 为 UTF-8 JSON 数组
   `["ds-harness-remote/lan-download/v1", connectionId, sessionId, transferId, ticket]`。
3. 新通道只接受该 transferId 的 `workspace.download.chunk`，沿用原连接的下载描述符、
   授权、窗口、分块和文件版本检查。关闭仍在原连接调用 `workspace.download.close`。
   原连接关闭时销毁子连接。票据协商不可用或建连超时可在首块前沿用原通道；
   身份、票据或协议校验失败、已发送分块请求后断线均终止，不跨通道重放。

#### 可选 LAN TCP 上传扩展

`workspace.upload.lan.v1` 依赖基础与二进制上传能力，只能通过已认证的
`harness.transport.describe` 获知。首个客户端为 Android：仅对至少 1 MiB 的二进制上传、
当前真实路径为 LAN、原生二进制 WebSocket sender 可用时尝试。聊天和控制流不迁移。
IPv6、P2P、TURN、Relay、旧 Host 和缺少原生模块的客户端沿用现有上传路径。

Client 从当前 WebRTC 选中路径读取 Host 的实际 IPv4 地址，再在**原认证通道**调用：

| RPC | Params | Result |
| --- | --- | --- |
| `workspace.upload.lan.open` | `{sessionId, uploadId, address}` | `{sessionId, uploadId, connectionId, url, expiresInMs}` |

此 RPC 只分配临时入口，不创建文件。Host 从认证连接取得设备静态公钥与 connectionId，
不接受 Client 自报身份；只接受本机网卡实际拥有的 RFC1918 IPv4 字面地址，并且当前
Host 观测路径必须为 LAN。每个认证连接最多两个入口，分别绑定一个 sessionId/uploadId。
入口为该地址上的随机 TCP 端口，固定路径
`/ds-harness-remote/upload/<32-byte base64url ticket>`；票据未使用时 10 秒过期，
一次 WebSocket upgrade 即消耗，错误路径不消耗。普通 HTTP 请求一律 404。

Client 必须验证返回的 sessionId/uploadId/connectionId 与当前操作完全一致；URL 必须为
`ws:`，主机字面地址与实际选中的 Host 地址一致，不能含用户信息、query、fragment、
任意路径或 DNS 名称。新 socket 使用独立的 Noise IK，会话双方仍校验原连接固定的静态
身份密钥。Prologue 是 UTF-8 编码的 JSON 数组：
`["ds-harness-remote/lan-upload/v1", connectionId, sessionId, uploadId, ticket]`。
Host 握手预算 5 秒，Android 从连接开始的总预算 3 秒；握手未成功不能发送上传 RPC。

握手后，每个二进制 WebSocket message 是一个 Noise ciphertext（最多 65,535 bytes）。
内部继续使用原 `SecureMessageCodec` 和二进制 RPC 格式，不再附加 RTC 的 8 KiB 分片。
只允许绑定 scope 的 `workspace.upload.open`（encoding 必须是 binary-v1）、
`workspace.upload.chunk.binary`、`workspace.upload.commit`、`workspace.upload.abort`。
不转发 Harness、插件路由、终端或其他业务。复用同一个连接所有者的 WorkspaceUploadHost，
保持真实会话工作区授权、目录身份检查、偏移与完整长度校验、限制、不覆盖原子发布和 fsync。
Android 仍最多四个 256 KiB chunk 在途，原生 sender 只传递 ciphertext 字节，不拥有密钥、
nonce、重连或重试逻辑。Host 最多接受 2 MiB / 8 条排队 RPC；空闲 120 秒清理。

入口与 socket 都属于原认证连接；断开、替换或撤销时销毁票据、监听器与 Noise session，
清理尚未提交的临时文件。切出 LAN 后拒绝后续数据请求。提交已完成时，即使响应丢失也不能
删除已发布文件；Client 必须把这种结果视为投递不确定，不能换通道重发。

未声明能力时不探测。协商返回不支持或入口不可达、且**尚未发送文件 open RPC**时，可以在
原通道执行一次正常上传。认证/帧校验失败、取消、连接替换不触发降级；文件 open、chunk、
commit 任意一次发送后失败，都不能回退重放。abort 是清理请求，可以通过原通道发送。

#### 生命周期、重试与落盘边界

每连接最多 2 个活动上传。Host 在工作区根目录排他创建随机 `.dsh-upload-*.part`
临时文件，权限为 `0600`。根目录必须经过 realpath 与目录身份验证。
Host 进程最多允许 4 个活动上传，活动上传声明大小之和最多为 4 GiB。
同一会话的活动上传声明大小之和最多为 2 GiB。
提交、取消或失败后，Host 释放对应的在途字节预算。
Host 不限制已完成上传的累计字节数或会话数量。
Host 在 `open` 时原子分配预算，并检查目标磁盘至少保留 32 MiB。
磁盘检查预留同一磁盘上所有活动上传尚未写入的字节。
Host 在每次写入前重查可用空间。磁盘之外的进程仍可同时占用空间。
每次分块写入都重新
验证根目录未被替换（realpath 与设备号/inode），会话 authority 则按有界频率重验
（至多 5 s 或累计 4 MiB 后再次解析，仍受每次 15 s 解析上限约束），并在 `open` 与
发布前的 `commit` 强制执行。目录改变或失去 authority 时拒绝继续；authority 在上传
中途丢失时，未提交数据只保留在临时文件中，`commit` 必须失败并清理，不能发布。
Host 本地进程仍保有原有文件系统权限，本协议不隔离恶意本地进程的并发目录修改。

未提交上传在空闲达到 2 min 后进入清理范围；Host 定时或处理下一次调用时回收。
取消、失败和连接断开也清理未提交临时文件；不得跟随被替换的根目录或删除被替换的
临时条目。进程崩溃后的残留不支持恢复上传。每次目录 authority 解析最多等待 15 s。
Host 当前不扫描或清理进程崩溃后留下的旧上传临时文件。

原子发布成功是提交点。提交点后的 abort、断线或 Client 取消不能撤销文件。
Host 为每连接最多缓存 64 个提交结果，保留至提交后 2 min 或被淘汰；缓存存在时，
同一会话、同一 `uploadId` 的 commit 重试返回原结果，不重复发布。重复 open 不是
幂等恢复；chunk 也不支持同偏移重放。chunk 结果未知或提交缓存已失效时，不得盲目重放。

commit 超时/丢包意味着结果未知，工作区中可能已有文件；重新上传必须使用新 `uploadId`，
并可能产生一个自动改名的副本。Client 在 open/传输失败时可用已知 `uploadId` 尝试 abort，
但不能把 abort 成功解释为“此前的 commit 未发生”。Client 本地取消应立即停止等待，
不能等待原 RPC 或 abort 回执后才释放上传队列；迟到回复不能继续分块或加入草稿。

Web 在选择、拖拽或粘贴文件后开始上传，每个输入栏最多保留 5 个文件；这是 Web 的
交互限制，不是 Host 全局配额。所有保留的上传成功前禁止发送；失败需重试或移除。
成功后将 Host 返回路径以普通文本（例如 `已上传文件：./report (1).txt`）插入草稿。
移除已完成条目只移除草稿引用，工作区文件保留。切换 Host/会话取消未完成上传并清除旧引用；
图片 Prompt 的既有行为保持不变。异步编码图片和发送确认回调必须重验当前会话、连接与
文件批次，不能漏过新加入的文件或清理其他会话的草稿/上传条目。同 Host/会话的连接对象
替换也要取消原连接的未完成上传，并使条目可重试。文件内容、文件名、绝对路径不得写入 Remote 日志。

#### 上传错误

错误仍使用 §16.3 的 envelope，不回显路径、文件内容、原始异常或 stack。
以下 `UPLOAD_*` 属于子系统扩展码，不要求加入 v1 标准错误码枚举：

| code | 含义 |
| --- | --- |
| `INVALID_MESSAGE` | 参数类型、额外字段、文件声明大小或 Base64 字符串长度等 schema 校验失败 |
| `FEATURE_NOT_SUPPORTED` | Host 没有安装该上传处理器 |
| `UPLOAD_INVALID_NAME` | 文件名不满足上述限制 |
| `UPLOAD_ID_IN_USE` | 当前连接中该 UUID 已用于活动上传或仍有提交缓存 |
| `UPLOAD_LIMIT` | 连接、Host、会话或磁盘额度不足 |
| `UPLOAD_WORKSPACE_UNAVAILABLE` | 会话无法解析为可信绝对工作区 |
| `UPLOAD_WORKSPACE_CHANGED` | 会话目录或根目录/临时文件身份改变 |
| `UPLOAD_NOT_FOUND` | 活动句柄不存在、已过期或 session 不匹配；无缓存的 commit 也返回此码 |
| `UPLOAD_INVALID_CHUNK` | 非规范 Base64、错误偏移、空块或解码后超限 |
| `UPLOAD_INCOMPLETE` | 收到的字节数不足声明大小 |
| `UPLOAD_NAME_CONFLICT` | 所有候选文件名均已占用 |
| `UPLOAD_TIMEOUT` | 目录 authority 解析超时 |
| `UPLOAD_CLOSED` | 上传连接已关闭 |
| `UPLOAD_FAILED` | 文件系统或其他内部操作失败，不公开原始异常 |

后端的 `ACP_*`、`CURSOR_*`、`CODEX_*` 等 authority 错误也可能直接返回，不表示可回退
到另一后端。Client 不应只按这张表推断全部错误。失败可能使该活动上传被清理；除仍在缓存
内的 commit 重试外，用户重新上传应创建新的 UUID，不自动重放有副作用的调用。

## 20. Events

当前 Host 发送 `harness.remote.frame` / `harness.remote.stream.closed`；CodeX 使用 `codex.app.*`，ACP 使用 `agent.acp.*` 事件。历史 `harness.api.*` 事件不由当前 Host 发送。

冻结 Android 原型事件（`session.created`、`session.updated`、`message.created`、
`message.delta`、`tool.started`、`tool.updated`、`tool.finished`、
`permission.requested`、`permission.resolved`、`agent.status`、`connection.stats`）
已退出协议，Host 不得发送，Client 不得依赖。历史类型概览见 §18。可选的 Attention Inbox 和传输升级分别使用 `attention.follow.event` 和 `remote.transport.upgrade.ice`。

Event envelope：

```json
{
  "v": 1,
  "id": "01KEVENT...",
  "type": "event",
  "timestamp": 1786000000000,
  "payload": {
    "event": "harness.remote.frame",
    "data": { "streamId": "example-stream", "hasValue": true, "value": {} }
  }
}
```

通用 event payload 由 `event` 与 `data` 组成，`seq` 和 `sessionId` 可省略。Host 发送流事件时可以不带 `seq`。Client 按所属流的契约处理游标，断线恢复见 §21。

### `harness.remote.frame`

普通 item 的 data 为 `{ "streamId": "...", "hasValue": true, "value"?: unknown }`。协商 stream transfer 后，超大 item 可改用 §19 的 `transfer` 描述符。`hasValue` 区分显式
`undefined` item 与无数据；该 event 不进入通用 seq replay buffer。

### `harness.remote.stream.closed`

data：`{ "streamId": "...", "reason": "cancelled|completed|failed|peer-disconnected", "failure"?: { "code", "message", "details" } }`。
Client 收到后结束对应 iterator；`failed` 必须以 Gateway 归一化 failure 拒绝 iterator。

## 21. Event Replay 与重连

`sync.from`、`sessions.get` 和旧通用 replay buffer 已退出 Plugin。Client 不得通过这些方法恢复会话，也不应持久化一个通用 lastSeq 并据此推断跨流完整性。

业务连接断开后，清理连接所属 RPC、stream、transfer 和待答句柄；新连接重新完成 membership、pinned identity 与 Noise 认证，重新打开官方 stream，由 Harness UI 或对应 CodeX/ACP Client 读取历史 baseline。各流的 seq/cursor 依其所属官方契约处理，不建立第二份持久化会话或重放结果未知的 mutation。

已协商控制租约且数据面健康时，控制面恢复不等于业务连接断开；按下述可选恢复契约保留原有流与计数器，不能先清理再伪造“无损恢复”。

## 22. Ping/Pong

Host 和 Client 通过 Control Channel 交换 `ping` / `pong`。独立 Relay data WebSocket 也可在该 socket 上交换心跳。加密业务层没有 `connection.ping` RPC。

自部署 Server 的心跳间隔默认 25 秒（可配置为 5–120 秒），在 `hello.ack.heartbeatIntervalMs` 中公布。按默认配置，心跳检查发现距上次有效 pong 已超过 75 秒时关闭连接。断开阈值可单独配置。
Control ping/pong 的 nonce 可用于估计 Server RTT。

关闭语义以 **close reason 为准，close code 视为随实现版本变化的传输细节**。所有端点
（Host plugin、WebRTC transport、Relay transport、各 App）必须按 (code, reason) 对分类，
不得单独比较 close code；共享实现为 `packages/protocol/src/close-semantics.ts` 的
`isServerShutdownClose()` / `isHeartbeatTimeoutClose()` / `classifyControlClose()`。

- **Server 重启 / 优雅关闭**：reason 恒为 `server shutdown`。自部署 Server（`apps/server`）
  发送 `4009`；完整 Server 目前发送 `4001`，其 `4009` 被保留给心跳超时，因此 Client /
  Host 必须把 `4001`、`4009`、`1013` + `server shutdown` 视作同一语义。该语义表示控制面
  暂时不可用：支持 lease 的 Client/Host 可以在租约有效期内保留已认证的数据连接并后台
  恢复控制面；`4003`（连接被替换）与 `4004`（设备撤销）不得保留。
- **心跳超时**：完整 Server 发送 `4009` / `heartbeat timeout`；兼容旧实现时 `4001` /
  `CONNECTION_FAILED` 同义。这只说明对端不再应答（与网络分区不可区分），是可重试的
  连接故障，可以像网络分区一样保留租约内的会话并重新授权/加密握手，不能重放业务请求，
  **不得**据此判定 Server 重启。
- `1013` / `rediscover gateway` 通知支持线路发现的端点清除该 Host 的线路缓存，随后通过原 Server 的 HTTP 发现接口重新查询。关闭原因不携带目标地址。其他 `1013` 关闭原因沿用各自语义。
- 其余 reason 一律不属于以上两种语义：`4001` 的其他 reason 仍可能是授权失败，
  `4008`（非法控制帧）、`4011`（协议版本不支持）、`4002`（凭据失效，走刷新流程）等仍须
  停止自动恢复或走各自的专用流程；`4003`/`4004` 永不保留。未识别的 code 不做保留，
  各端点按自身既有策略决定是否重连（WebRTC/Relay 传输视为终态，Host 控制面继续重连）。

**重连退避**：任何掉线都必须退避，不得立即重试形成重连风暴。统一采用 **全抖动（AWS full
jitter）**：第 n 次重试的等待恒为 `[0, cap]` 内的均匀随机值，`cap` 为该循环的最大延迟——
Host 端 `reconnect.maxDelayMs`（默认 30s）、Client 载体重连同样是 `reconnect.maxDelayMs`、
WebRTC/Relay 控制面固定 15s。首次与后续重试使用同一窗口，不再按 `server shutdown` 区分：
重启本身就是最坏情况，同样落在该窗口内。默认 30s 是有意偏保守：每次重连都会触发认证与
设备发现请求，宁可拉长持续宕机时的重试间隔，也不在 Server 刚恢复时制造请求洪峰。

- 每次独立抽取等待时间，期望约为 `cap/2`。`cap` 是单次等待的上限，连续两次重试可以相隔更短。
- `reconnect.initialDelayMs` 与 `reconnect.jitter` 仍被接受（兼容既有配置），但不再参与
  延迟计算；只有 `maxDelayMs` 决定上限。
- 退避只决定“何时重连”，不改变 lease 的授权预算；退避期间的保留与恢复仍受 lease 约束。

Control ping：

```json
{
  "v": 1,
  "id": "01K...",
  "type": "ping",
  "timestamp": 1786000000000,
  "payload": { "nonce": "01K..." }
}
```

pong 回显 nonce。Heartbeat 不能携带业务数据。

## 模型共享 `model.share.v1`

支持模型借出的 Host 在 `harness.transport.describe` 中声明 `model.share.v1`。以下 RPC 仅在既有 Noise 加密连接内调用；借出方以连接认证的设备身份识别调用方，不接受请求指定设备身份。旧 Host 未声明该能力时，Client 不应假定其支持这些方法。

授权边界不是按设备配置的模型规则：共享哪几个模型由 Host 的共享列表决定，谁能用则复用插件既有的「是否允许被控」开关（`hostControl.enabled`）。不允许被远程控制的 Host 也不出借模型，因此 `list` 与 `open` 都在每次调用时重新检查该开关。

- `model.share.list`：参数为严格空对象；返回 `{ enabled, models, incomplete? }`。当模型共享关闭、共享列表为空或该 Host 不允许被远程控制时，返回 `{ enabled: false, models: [] }`。`models` 只包含该 Host 当前共享的目录项：`id`（`provider::model`）、`provider`、`model`、`name`，以及可选的 `contextWindow`、`maxTokens`、`reasoningEfforts`、`inputModalities`。不返回 provider 配置或凭据。若某个 provider 的模型目录本次读取失败，`incomplete` 为 `true`，表示 `models` 只是部分视图；借用方此时**不得**据此撤销 provider 或释放承载流的连接，应保留现状并在下次同步重试。
- `model.share.open`：参数为 `{ modelId, streamId, messages, system?, tools?, temperature?, maxTokens?, stop?, reasoningEffort? }`，禁止其他字段。`messages` 为非空数组；`system` 为字符串，`stop` 为字符串数组；`streamId` 为 1..128 字符，`modelId` 为 1..256 字符。Host 重新检查模型共享开关、该模型是否仍在共享集合内、该 Host 是否允许被远程控制，以及共享并发上限；成功返回 `{ streamId }`。共享关闭、不允许被控或模型未共享返回 `PERMISSION_DENIED`，超限返回 `RATE_LIMITED`。模型调用不可自动重放。旧 Host 的严格 schema 不接受新增的 `system` 或 `stop` 参数，使用这些参数时两端须更新到支持它们的版本。
- `model.share.chunk`：参数为 `{ streamId, waitMs? }`，`waitMs` 为 0..30000 毫秒整数。响应为 `{ streamId, chunks, done, finished? }`；`chunks` 是有序的 LLM 增量，`finished` 表示终态，包含 `reason` 与可选的 `failure`（契约见下文的失败转发规则）。流状态绑定连接；连接中断时调用方不得在新连接上继续读取旧流。
- `model.share.close`：参数为 `{ streamId }`，返回 `{ closed: true }`，重复关闭可安全处理。取消发出后，并发名额须等底层模型流实际退出才释放。
- `model.share.attach`：参数为 `{ streamId, attachmentId, mediaType, data }`，`mediaType` 限于 `image/png|jpeg|webp|gif`，`data` 为规范 base64 且不超过 `MODEL_SHARE_ATTACH_MAX_BASE64`（按协商后的 16 MiB 单条消息上限计算，为 12 MiB，对应约 9 MiB 原始图片）；返回 `{ attachmentId }`，即原样回显借用方的 id。图片的 `attachmentId` 是单机附件存储的不透明句柄，借用方无法用自己的引用让借出方解析，因此必须把字节交给借出方——但借出方**只在内存中为本次调用保留**，经请求级 `options.attachments` 传给支持它的 `LlmRuntime`（不全局包装 `ctx.attachments`，不写入附件库、不产生临时文件；若借出端 `ctx.llm.supportsRequestAttachments !== true` 或缺少内存 `deriveRequestImage`，则目录仅声明文本输入，`attach` 与带图 `open` 直接以 `UNSUPPORTED_CONTENT` 拒绝；内存编码结果必须满足 provider `target` 的宽高和字节硬上限，不一致或超限以 `IMAGE_REQUEST_TOO_LARGE` 拒绝）。`attachmentId` 由借用方构造为 `<streamId>:<本地 id>`，`streamId` 使用随机 UUID；Host 仍以连接和请求独立的内存表隔离附件，不能将 Client UUID 当作安全边界，即使不同设备使用相同 id 也不得相互影响。`streamId` 必须属于调用方设备；图片通常先于 `open` 到达，借出方允许为尚未开启的流暂存（计入全局 64 MiB 暂存预算与 `retained + pending <= 32` 上限，60 秒空闲自动回收）并在 `open` 时认领，取消或 `open` 失败即释放。单次调用累计不得超过 `MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES`（20 MiB 原始字节），借用端与借出端都校验，超限整次调用失败而不是丢弃部分图片。字节在调用结束、失败、取消、空闲回收或断线时释放。该接口与 `list`/`open` 同样受模型共享和「允许被控」开关约束，**并且要求共享列表非空**。不复用 `api/session/uploadFileBinary`：那条路由按 `sessionId` 解析 Agent，而借用调用在借出方没有会话。

Host 每流最多缓存 512 KiB 的 JSON 增量或 512 项；超限取消调用，以 `MODEL_SHARE_BUFFER_LIMIT` 结束。所有连接合计最多保留 32 条未读取完毕、正在打开或已暂存的流（`retained + pending <= 32`），且所有流合计暂存图片不超过 64 MiB；超限拒绝新流或新附件并返回 `RATE_LIMITED`。连续 60 秒没有读取或未打开的流会被取消并回收；底层 provider 若尚未退出，仍占用并发名额。

策略变化对运行中的流是**按模型选择性生效**的：关闭模型共享、清空共享列表或关闭「允许被控」时中止全部流；仅移除部分模型时，只中止使用这些模型、已不再获授权的流，使用仍被共享模型的流继续运行。被中止的流以 `finished.reason: "cancelled"` 正常结束，借用方不得在新连接上续读。

**provider 错误原样转发。** 借出方调用本地 provider 时，若 LLM 服务返回错误，其失败对象除长度截断外不做改写，放进响应传给借用方，借用方也不再改写，因此借用调用的失败原因与直接使用该 provider 一致。`finished.failure` 的字段与运行时 `LlmFailure` 对齐：必填 `code`、`message`，可选 `status`（100–599 整数）、`providerRetryAfterMs`（正数）、`requestId`（非空字符串）、`offloadImages`（正整数）。这些可选字段必须一并转发——`IMAGE_OFFLOAD_REQUIRED` 搭配 `offloadImages` 驱动借用方的图片卸载与自动重试，`providerRetryAfterMs` 驱动退避，`status` 与 `requestId` 用于诊断；丢弃会让借用调用与本地调用行为不一致。

两条路径的载体不同：

- **流式 `finish`**：终态 chunk 进入 `chunks`，同时它的失败字段也构成 `finished.failure`，两者是同一个规范化后的对象，内容完全一致。
- **调用或迭代抛出异常**：没有终态 chunk，只有 `finished.failure`。客户端不得假定 `chunks` 里一定有一个 `finish`。

一次调用只产生一个终态，不得因同时收到错误 chunk 与终态而重复报错。

字段长度受契约约束：`code` ≤128、`message` ≤4096、`requestId` ≤256 字符。**发送端须自行截断超限文本**，而不是依赖借用方解析失败——否则整条流会被当成传输错误。转发错误不等于写日志：借用方日志只记错误码，不写 provider 文本、凭据或请求内容。

**共享层错误仍由本层给出明确提示。** 属于模型共享自身、provider 未产生的错误使用各自的码与文案，便于借用方判断下一步：连接不可用（`BORROW_NOT_CONNECTED`，不自动重放本次调用）、模型未共享或被控关闭（`BORROW_NOT_LENT`）、并发已满（`BORROW_HOST_BUSY`）、流已取消或过期（`BORROW_STREAM_GONE`，不能续读）、共享流缓冲超限（`MODEL_SHARE_BUFFER_LIMIT`，属传输限制而非 provider 错误）。这些提示只基于明确的共享层或传输层错误码，不得把未知错误猜成其中一种。Host 的 RPC 拒绝若不属于上述已知类别，借用方以 `BORROW_HOST_FAILED` 呈现：保留 Host 给出的消息文本，但**不保留**其错误码。详细使用说明见 [模型共享](model-sharing.md)。

## 23. 错误码

### Protocol / Version

- `INVALID_MESSAGE`
- `UNSUPPORTED_VERSION`
- `CAPABILITY_NOT_SUPPORTED`
- `METHOD_NOT_FOUND`
- `METHOD_NOT_ALLOWED`
- `REQUEST_CONFLICT`
- `FRAME_TOO_LARGE`
- `RATE_LIMITED`

### Auth / Device

- `AUTH_REQUIRED`
- `AUTH_INVALID`
- `ACCOUNT_AUTH_REQUIRED`
- `TOKEN_EXPIRED`
- `DEVICE_NOT_FOUND`
- `DEVICE_REVOKED`
- `DEVICE_OWNERSHIP_REQUIRED`
- `MEMBERSHIP_REQUIRED`
- `PEER_IDENTITY_MISMATCH`
- `HOST_REGISTRATION_CODE_NOT_FOUND`
- `HOST_REGISTRATION_CODE_EXPIRED`
- `HOST_REGISTRATION_CODE_CONSUMED`

### Connection / Transport

- `HOST_OFFLINE`
- `CONNECTION_NOT_FOUND`
- `CONNECTION_FAILED`
- `CONNECTION_REPLACED`
- `P2P_FAILED`
- `TURN_UNAVAILABLE`
- `RELAY_UNAVAILABLE`
- `SLOW_CONSUMER`
- `SECURE_CHANNEL_FAILED`

### Harness

- `HARNESS_UNAVAILABLE`
- `HARNESS_VERSION_INCOMPATIBLE`
- `RESPONSE_TOO_LARGE`
- `SESSION_NOT_FOUND`
- `SESSION_NOT_READY`
- `AGENT_BUSY`
- `PERMISSION_DENIED`
- `PERMISSION_NOT_PENDING`
- `RPC_TIMEOUT`
- `FULL_RESYNC_REQUIRED`
- `INTERNAL_ERROR`

错误 message 面向用户但不包含内部路径、stack、secret 或原始异常。`retryable` 只表示同一操作稍后重试可能成功，不代表 Client 应自动重放非幂等请求。`error.payload.connectionId` 为可选字段；存在时错误作用域仅限该逻辑连接。

Control 和 RPC 的错误码字段均接受非空扩展字符串。子系统扩展应使用稳定前缀。
当前前缀包括 `CODEX_*` 和 `UPLOAD_*`。扩展码不属于上面的 v1 标准错误码集合。
上传错误及重试语义见 [Workspace upload](#workspace-upload)。

## 24. 默认限制

| 项 | 默认限制 |
| --- | --- |
| Hello timeout | 5 s |
| Host registration code TTL | 10 min |
| Control JSON frame | 64 KiB |
| Relay Control JSON frame | 1 MiB |
| Reassembled secure message | 4 MiB by default, 16 MiB after negotiation |
| Harness business transfer chunk（解码后） | 512 KiB |
| Harness Typert Remote transfer | 288 MiB；每连接输入/输出各 2 个；2 min idle |
| Codex App Server / Agent ACP transfer | 512 KiB chunk；288 MiB；每连接输入/输出各 2 个；2 min idle |
| 工作区二进制下载 | 默认每块 512 KiB，协商后可用 1、2 或 4 MiB；每连接最多同时下载 2 个文件 |
| RPC text input | 64 KiB |
| Workspace upload file | LAN / direct P2P：1 GiB；TURN / Relay：Server 下发 `maxUploadBytes` 时以该值为准（≤1 GiB），否则普通 20 MiB、会员 100 MiB；未知：同上；允许零字节 |
| Workspace upload chunk（解码后） | JSON 为 64 KiB，协商 binary-v1 后为 256 KiB，以 open 返回的 chunkBytes 为准 |
| Workspace active uploads / connection | 2；2 min idle 后回收 |
| Workspace active uploads / Host | 4 |
| Workspace active upload bytes / Host | 4 GiB |
| Workspace active upload bytes / session | 2 GiB |
| Workspace upload disk free space | 32 MiB；另预留活动上传尚未写入的字节 |
| Workspace upload authority lookup | 每次最多 15 s |
| Workspace upload commit cache / connection | 最多 64 项；提交后最多 2 min |
| Web composer files | 5；仅 Web 交互限制 |
| 同连接 pending RPC | 128 |
| 同 session pending permission | 16 |
| ICE candidates / connection | 256 |
| Heartbeat interval | 25 s |
| Heartbeat disconnect | 75 s |
| 通用 Event replay buffer | 不提供；恢复读取所属领域的历史 baseline |

工作区上传采用上述固定限额，`chunkBytes` 由 open 返回，不新增 hello/system.info 字段。
其他可协商限制通过 hello.ack 或对应 capability/操作响应公布；system.info 已退役。超限必须返回稳定错误或关闭违规连接，不能无限缓存。

## 25. 安全不变量

所有 conforming 实现必须满足：

1. 账号归属是 Host/Client 访问边界，device token 只能代表其所属账号内的设备。
2. Membership、双方账号一致性、Host/Client 本机 pinned peer 和 connection identity key 绑定必须同时成立。
3. Remote RPC/Event 不以明文经过或落盘到 Server。
4. TLS/WSS 不能替代 Noise secure channel。
5. Client 不能请求通用 shell/filesystem RPC 绕过 Harness；原生 terminal、loopback 与经 capability 协商的 `workspace.upload.v1` 各自遵循固定边界。上传只写入 Host 为当前会话验证的根目录，不接受 Client 目标路径。
6. Permission 只能映射 Harness 当前 request，默认 fail closed。
7. `harness.remote.call.endpoint`、`codex.app.call.method` 与 `agent.acp.call.method` 必须命中各自编译期固定 allowlist；禁止通过对象反射、Typert/Cordis registry、service 名或任意 endpoint 扩权。唯一有界例外：Host 所有者可在本机显式批准精确 `<namespace>/<method>` 的第三方 Harness 一元端点（手动 `remoteRpcAllowlist` 与按包保存的 `remoteRpcPluginGrants` 默认为空，与 §16.4 的 HTTP 接口合计最多 64 条）。插件开关只批准用户确认的端点快照，调用时须复核包归属，注册表变化不得自动增加授权。内置命名空间、`$events*`、流、transfer 与插件管理路由始终拒绝，附加白名单仅适用于 unary `harness.remote.call`，不适用于 `openStream`，且远程客户端不得修改。
8. 当前 Harness v1 只允许 Remote `allow_once`/`deny`，不得伪造 session grant。
9. Device revoke 使 token、membership 和现有 connection 失效。
10. 重放/乱序/身份不匹配的 secure frame 必须拒绝。
11. Host/Client 首次账号归属必须由同一 Server 的账号授权；Host 也可使用该账号生成的
    一次性主机匹配码。同一安装仅可用 device token 注册独立的相反角色；device token
    仍不可调用账号接口，切换 Server 不得复用旧 origin 的身份、凭证或授权状态。
12. 日志禁止记录 token、code 明文、key、prompt、source、workspace 和 tool output。
13. Admin 无法从数据库或 API 获取 E2EE conversation。
14. 未协商 capability 的功能不得调用或展示为可用。
15. Codex Thread 继续归 Codex App Server 所有；Remote 可在 Client Plugin 内临时伪装为原生 Workspace/Session/Event，也可在 Android 内存中投影为已有移动端 Workspace/Session/Chat 供展示与操作，但不得写入 DSH SessionStore、Workspace 数据库、Harness 日志或另建 CodeX 数据存储。

## 26. Conformance 测试

共享[协议向量清单](../packages/protocol/fixtures/protocol/v1/manifest.json)覆盖帧解析、版本与能力协商、凭据格式、大小限制、带内传输升级 RPC 名称和工作区二进制帧头校验。另有独立的 [Noise IK](../packages/protocol/fixtures/crypto/v1/noise-ik.json)、[配对证明](../packages/protocol/fixtures/pairing/v1/proof.json)、[二进制工作区响应](../packages/protocol/fixtures/protocol/v1/workspace/binary-read.json) 与 [secure message 上限协商](../packages/protocol/fixtures/protocol/v1/negotiation/secure-message-limit.json) 向量。

以下为实现相应能力时的 conformance 要求，涉及连接状态、授权与文件系统的行为还需用端点测试验证。

- JSON/envelope/schema/version vectors
- RPC correlation、timeout、late response 和 idempotency
- Workspace upload 分块顺序/规范 Base64/声明大小校验、零字节与同名字节完整性
- Workspace upload 连接/会话/后端 authority 隔离、路径穿越与根目录/临时条目替换拒绝
- Workspace upload 取消/空闲/断线清理、迟到目录解析取消与提交点后文件保留
- Workspace upload 提交缓存幂等、缓存失效后的结果未知与旧 Host capability 降级
- 原生流顺序、历史 baseline 恢复、重复/迟到帧隔离与不重放 mutation
- Host/Client account authorization、owner mismatch 与跨账号访问拒绝
- Host registration code expire/single-use
- Noise IK handshake、peer mismatch、tamper、replay。长期连接 rekey 见 §12.3
- signaling/relay membership authorization
- Relay capture 无法解密业务 payload
- permission allow/deny/cancel/timeout/disconnect fail-closed
- transport 从 P2P/TURN 降级 Relay 后保持 session continuity

UI 排版、静态说明和 Admin 普通筛选不属于协议 conformance。

## 27. 实现差距管理

共享类型、runtime schema、Host/Client 接入和 Server 支持范围需要一致；类型存在不能单独证明符合本规范。未完成工作见 [TODO](TODO.md)。

实现阶段应维护 checklist：

- 每个本文 frame/type 都有 schema。
- 每个 schema 都有正反测试 vector。
- Noise library 和握手 transcript 已固定。
- Server 只解析 control envelope，不解析 relay plaintext。
- Host Typert bridge allowlist 与真实 Harness API 一致。
- 验证 Remote Web 与 Host Plugin 的互操作。

### CodeX Session workspace and terminal scope

A Remote `workspaceFileScopeId` or terminal `agentId` may identify either a Harness
Session or a CodeX Session. CodeX sessions use the form `codex:<threadId>` and are
resolved by the Host; they are never looked up as Harness agents. The Host obtains
the current CodeX thread `cwd`, creates an independent workspace-file scope and
terminal context per thread, and applies the same path normalization, realpath,
symlink, size, terminal ownership, and Remote settings checks as Harness sessions.
CodeX directory and terminal scopes stay within the thread workspace. Authorized sessions can also read ordinary files by absolute path under the Host user’s home, POSIX temporary directory, `/mnt/data/`, or non-system Windows data drives, subject to the protected path checks, independently of execution permissions. Invalid, ended, or
cwd-less threads return stable `CODEX_SESSION_INVALID`, `CODEX_THREAD_UNAVAILABLE`,
or `CODEX_WORKSPACE_UNAVAILABLE` errors. Server transport only forwards encrypted
RPC and does not perform this mapping or authorization.

CodeX terminals reuse the official `terminal/*` semantics unchanged: `environment`
returns `{cwd,maxInputBytes,maxCols,maxRows,scrollback}`, `shells` returns
`{path,args,name}`, and `list` / `create` / every snapshot and state `info` carry the
official `WebTerminalInfo` including `controllerId`. `write|resize|rename|close`
resolve to void, `retain` acknowledges with `{type:"retained"}` without taking input
ownership, and `follow` starts with `{type:"snapshot",sequence,screen,info}` followed
by `{type:"output",sequence,data}` where each `sequence` is exactly the previous one
plus one. CodeX and ACP share a Host-owned `RemoteTerminalController`, without
registering Harness Agents or writing SessionStore. Shell discovery uses the
Host subprocess execution environment and verifies installed candidates. The
provider's default shell is first; ordinary POSIX shells use `-i`, PowerShell uses
`-NoLogo`, and cmd uses no extra arguments. `create.request.shellPath` may select
only an exact verified candidate. An unavailable declared default fails rather
than silently selecting a different shell. Older local providers without discovery
verify only the Host-local environment/account default shell, without treating
unclassified provider errors as missing candidates.

The Host starts shells through its `subprocess` service (PTY, supported shell
activity inspection, containment and process-range termination) when available.
Allocation cancellation is detached after publication: request timeouts and
transport disconnects cannot kill committed terminals. The compatibility fallback
is a plain pipe; it cannot provide PTY resize or terminal job control.
After allocation passes its cancellation and enable checks and starts the output
pump, creation remains successful even if the request is cancelled before its
response returns; this preserves the committed terminal's device claim.

The controller maintains a bounded xterm headless screen and serializes its current
state for `snapshot.screen`; Clients reset their emulator before applying it. A
snapshot may include fewer scrollback rows to stay within 256 KiB. Each output
frame contains at most 16,384 UTF-16 code units, preserving surrogate pairs, and
slow followers fail explicitly when their queued JSON frames exceed 1 MiB. A new
attachment recovers the screen; input is never replayed. Terminal policy and tool
dispatch must resolve the same session; conflicting `agentId`, `sessionId` or
`workspaceFileScopeId` values fail closed.

Creation is idempotent for an active `(sessionId,id)`, including pending allocation;
there are at most 8 retained/pending terminals per session and 256 per domain.
`follow` grants input to that physical attachment; a newer follower or detachment
revokes the old input claim. `retain` keeps a window hold without taking input.
Input additionally requires that the current controller follower belongs to the
calling connection; reusing an attachment ID on another connection does not grant
the old connection access. Disconnect also fences pending follower opens.
A shell is reclaimed only after two hours of continuously confirmed idle activity
without holds or followers; unsupported/unknown activity and busy jobs never
qualify. Disconnect only detaches subscriptions. Backend reconfiguration and Host
shutdown cancel pending allocations and await process cleanup; failed cleanup
keeps the terminal and its device ownership closed to input for explicit retry
and periodic cleanup retry. No terminal output is written to logs or persistence.
ACP cleanup errors do not skip changed backend shutdown. Unfinished backend
reconfiguration is retained separately from the desired configuration: affected
backends cannot accept RPC or restart until cleanup succeeds, and saving the same
settings retries that cleanup. Unchanged backends remain usable.

### ACP catalog reads without prewarming

`agent.acp.call` 内的 `dsh/sessionList` Params 新增可选布尔字段 `prewarm`，默认 `true`。
`false` 仅关闭该次列表读取触发的空闲 CLI 预热，不改变后端选择、身份/权限校验或 catalog
来源；Android 批量读取各目录时使用它，防止为每个目录启动一个进程。此字段不扩展 method
allowlist，也不提供文件写入能力。

### ACP shared workspace tools and live AGY models

`agent.acp.workspace-files.v1` enables readonly workspace files. `agent.acp.terminal.v1`
is advertised only while the Host Remote terminal setting is enabled. These shared workspace tools cover the implemented ACP backends, including Cursor, Antigravity, Pi, OpenCode, Claude, Hermes, Kimi and Copilot; session scope is supplied by the backend, never a client cwd.
`agent.acp.antigravity.models.v1` enables the live installed AGY model catalog and
confirmed per-conversation model/effort selection. Remote versions below `0.5.0`
continue to ignore `workspaceTypes`; newer clients require these optional capabilities.

- `agent.acp.call` method `dsh/toolCall` takes `{sessionId,backend,endpoint,args}`.
  `sessionId` is the native ID; every scope in `args` must equal its UI ID
  (the matching backend prefix, such as `cursor:<nativeId>`, `acp:<nativeId>`, `claude:<nativeId>`, `hermes:<nativeId>`, `kimi:<nativeId>` or `copilot:<nativeId>`). The fixed unary endpoints are
  `workspaceFiles/list|stat|read|readBytes|readAll` and
  `terminal/environment|shells|list|create|write|resize|rename|close`.
- `agent.acp.stream.open` accepts an optional `tool:{backend,endpoint,args}` with
  only `workspaceFiles/changes|terminal/follow|terminal/retain`. Tool values use
  `agent.acp.frame` with the explicit `streamId` and
  `frame:{method:"dsh/workspaceTool",params:{value}}`. Agent updates continue to
  use session-scoped delivery. Existing stream close and disconnect cleanup apply;
  late opens after cancellation release their subscriptions.
- Host scopes come only from canonical session creation or the Host transcript
  catalog. Missing scope, backend mismatch, cross-session IDs, path traversal and
  symlinks outside the root fail closed. Terminals keep the shared native snapshots,
  monotonic output sequences, device ownership and connection attachment policy.
  Disconnect retains terminals for reconnect; domain shutdown ends its processes.
- `dsh/sessionModels` takes `{sessionId,backend:"antigravity"}` and returns
  `{current,routable,groups,failures}` in the existing session model shape.
  `dsh/selectModel` additionally takes `{model,reasoningEffort?}` and returns
  `{selected}` only after resuming the same AGY conversation with validated CLI
  `--model`/`--effort` flags. Model IDs and effort variants come from `agy models`;
  Thinking variants use their CLI model ID and do not pass an invalid `--effort thinking`.
  Selection is rejected during a prompt or another model change. Until an explicit
  choice is confirmed, `current.model` is `host-settings`; it does not claim a default
  model that the Host has not reported. Existing Host configuration and permissions
  remain active. Clients without these optional capabilities keep Host settings.
  The live model directory is cached for the Host backend lifetime; concurrent
  reads share discovery, failed discovery can retry, and reloading the backend
  invalidates the cache. Selecting the confirmed model and effort again is a no-op.
  Optional `agent.acp.antigravity.model-load.v1` means selection also loads a
  Host-discovered conversation directly with its target model and canonical cwd;
  clients may omit the preceding `session/load`. Without it, keep the load step.
  The Host emits a session update `{sessionUpdate:"model_selection",selected}`
  after confirming selection and before prompts with that selection. Clients
  preserve the selected model in each turn's message source and do not relabel
  earlier replies after a model change. AGY transcripts without model metadata
  must not be assigned a fabricated historical model.

ACP model selection also accepts `backend:"cursor"|"claude"|"pi"|"opencode"|"hermes"|"kimi"|"copilot"` through the same
`dsh/sessionModels` / `dsh/selectModel` envelope, alongside `dsh/sessionModes` / `session/set_mode` (using upstream
`session/set_mode` or `mode` `configOptions`). Pi uses its wrapper's reported
model/thinking options. Cursor, Claude, OpenCode, Hermes, Kimi and Copilot use the session's `configOptions` (including
grouped model choices), or legacy `models.availableModels`; no static catalog
is advertised. The Host loads saved sessions only with catalog-validated cwd,
deduplicates live loads, and excludes history replay from live streams.
Cursor, Claude, OpenCode, Hermes, Kimi and Copilot changes use upstream `session/set_config_option` keys `model`
and `effort` / `thinking` (`thought_level` category), or legacy `session/set_model` when only legacy models are reported.
Copilot filters out `#autopilot` / `autopilot` modes on `session/new`, `session/load`, `session/fork`, `dsh/sessionModes`, and `session/set_mode`.
These upstream methods are not exposed as generic Remote RPC. Selection is
per session, rejected during prompts/another change, and acknowledged only
after upstream success; modern config responses/updates must confirm the value.
Effort choices apply only to the current model: select a different model first,
then read its effort choices. Missing catalogs and rejected changes never become
successful local selections. Cursor uses one process per session because its upstream
model manager is process-wide (maximum 30 active sessions plus the catalog process);
Claude keeps per-session model state in its existing adapter. Neither adds generic
configuration RPC or fabricated choices. The display name is `Claude`, backend ID `claude`.


### Optional read-only history preview

`codex.app.call` accepts `{method: "dsh/sessionHistory", params, previewHistory: true}` on supporting Hosts. Ordinary history is returned directly up to 2 MiB. Tool-result bodies over 4 KiB are represented by an opaque `remoteDetail: {threadId, detailId}` handle; the original remains in a per-authenticated-peer memory cache (64 entries, 16 MiB, ten minutes). `dsh/historyDetail` accepts exactly that pair, verifies the peer/thread/expiry and revalidates `thread/read` before returning the original through the existing bounded transfer. Handles never authorize mutations. Clients fall back to the existing read-only transfer only on `INVALID_MESSAGE` (older Host) or `RESPONSE_TOO_LARGE`; timeouts and authority failures are not replayed.


### Core 0.3 recommendations and session controls

When the Harness bridge is available, `harness.transport.describe` advertises
`harness.remote.core03.v1`. It describes the bridge allowlist. The connected
Core still decides whether a service is present and a request is valid.

- Calls: `actionCards/act`, `pluginRecommendations/describe`, `goals/get`,
  `sessionStatus/mark`, `sessionAutoResume/decide`, `subagents/interruptByUser`,
  `subagents/selectModelByUser`, `mcpManager/probe` and `mcpManager/restart`.
- Streams: `sessionStatus/follow`, `sessionAutoResume/watch` and `mcpManager/watch`.

For an official recommendation send only `{ args: { agentId, cardId, verb } }`.
The Host verifies the exact proposal in the session projection. `dismiss`
requires no plugin mutation. `enable` is limited to shipped optional or profile-installed official bundles
under the existing management policy. Install, build approval, page generation
and arbitrary actions stay local. Return Core's receipt unchanged. After an
uncertain response read the projection again without replaying the decision.
Clients without the capability should direct users to the Host.

### Official plugin management (2026-10-22)

The authenticated Typert channel allows fixed official plugin-page endpoints, including `pluginManager/listBundles`, `pluginManager/listPlugins`, `pluginManager/listVersions`, `pluginManager/readBundleDetail`, `pluginManager/setBundleEnabled`, `pluginManager/setPluginEnabled` and `pluginManager/updateBundle`. Enablement keeps
the official `{ args: { name, enabled } }` / `{ args: { id, enabled } }` envelope
and native saved/runtime/restart outcomes. The Host checks the current official
inventory before mutation; unknown/read-only entries, Remote itself and bundles
containing Remote are rejected. These endpoints cannot be opened as streams.
Plugin configuration continues through the existing official `settings` endpoints;
Remote access namespaces remain local-only. Third-party bundle updates use the official manager; Remote itself and any bundle containing it remain protected. Arbitrary install/remove and unlisted plugin-manager methods remain disallowed; local self-update has a separate control path.
This adds no new wire format or capability and requires an updated Host plugin.


## Optional WebRTC control recovery

The additive `transport.webrtc.resume.v1` contract is specified in
[WebRTC control recovery](design/control-recovery.md). After Noise authentication, both endpoints send `connection.lease.request` with `{ connectionId, requestId, ticket }`. A matching `connection.lease.ack` carries both IDs, a replacement ticket and `leaseMs: 300000`. An explicit `connection.lease.close` identifies the connection by `connectionId`. Only a confirmed, unexpired lease permits continued use of a healthy data channel after control loss. The bundled single-account Server does not advertise this capability.

## Device pairing v1

The full Server and the self-hosted `apps/server` support phone confirmation followed by one local Host code submission. On `apps/server`, at least one device must already have an active registration under the configured Web account. Pairing grants access only to the confirmed pair and never creates a separate `device_only` account on that Server. New Hosts accept incoming connections only. See the [pairing contract and mobile integration](device-pairing-v1.md).

### Remote official attachment uploads

The Remote browser client replaces the live `fileUpload.post` carrier when the
Host reports Remote mode. Returning to local mode restores the shell's original
carrier, including its Worker or shell-specific upload transport. In Remote mode,
`api/session/uploadFileBinary` attachments enter the Client-local control operation `plugin.route.call`
with body `{ endpoint: "image", payload: { sessionId, mediaType, name?, data } }`
for images, or `{ endpoint: "file", payload: { sessionId, name?, data } }` for
ordinary files, including empty files.
`data` is base64; PNG/JPEG/WebP/GIF are accepted. This local control operation does not expose the upload path through the encrypted Bot route allowlist. The Client runtime routes
attachments through the dedicated `remoteUploads/upload` Harness Remote endpoint
(`remoteImages/upload` remains an alias),
using the existing ordered `harness.remote.transfer.*` protocol for oversized
requests. Individual encrypted frames remain below 4 MiB. Image acceptance is
controlled by the official Host service's `imageLimits` (`maxImageBytes`,
`maxMessageImageBytes`, dimensions, pixel count and media types), rather than a
2 MiB Remote image limit. A 192 MiB raw-image transport safety ceiling keeps
base64 requests within the existing 288 MiB aggregate transfer budget.
The native `fileUploads/upload` RPC is also forwarded for IDE clients submitting
encoded bytes. Ordinary files use the official file storage service; Remote
never accepts a destination path. The Host sanitizes the display filename and
stages the upload under the receiving Session. Prompt file blocks carry only
`{ type: "file", receiptId }`. Current Hosts also accept those file receipts in
`commands/execute.submittedAttachments`; older Hosts reject them rather than
dropping the attachment.
The Host reconstructs the raw-byte request to the fixed official upload route,
using its authenticated local Connection carrier. Official Session staging and
attachment receipts are preserved; no client-local attachment reference is
substituted. Disconnection, unsupported Host versions and non-Harness backends
fail closed. Upload mutations are never automatically retried. Older Hosts
reject the new endpoint and must be upgraded on both ends.

### Client-local `@file` mentions in Remote prompts

When a Desktop client selects a Remote Harness workspace, its local
Remote plugin intercepts `session/prompt` before forwarding. Standalone native absolute `@file` mentions in user text (for example
`@C:\\...` on Windows or `@/Users/...` on macOS, with quoted paths for spaces) are
checked against the selected remote workspace's `fileReferences/list` first.
An exact remote file candidate remains a text mention for the remote Host.
Otherwise, an existing client-local file is read by the client machine's Host process, uploaded with the existing
`fileUploads/upload` call into the selected remote Session, and replaced by
`{type:"file",receiptId}` content blocks. The client forwards the prompt only
after each upload returns a valid receipt. Missing, non-regular, symbolic-link,
or oversized client-local files fail the prompt. Paths absent on the client remain
text mentions for remote Host resolution.
At most four files and 192 MiB total are accepted per prompt. Non-absolute and non-native `@` references keep their existing behavior. The remote Host's
attachment service still controls file acceptance and storage.

Desktop can also convert files selected with **+**, dropped or pasted into absolute
mentions. In CodeX and ACP sessions, the Client checks references inside the
session root using `workspaceFiles/stat`. Existing remote references stay text.
For local regular files the Client uses the negotiated `workspace.upload.v1`
channel, then substitutes the committed relative path (including any collision
suffix). Repeated paths in one prompt reuse the same commit. The same four-file
and 192 MiB aggregate limits apply, subject to the per-transport limit. A failed
or uncertain upload stops the prompt without automatic retry. Browser file
uploads use session-bound, one-use receipts on the Client. No local path is
accepted as an argument to a Host upload RPC.

### Optional independent connection racing

A Gateway may include a positive `webrtcFallbackTimeoutMs` (at most 2,147,483,647 ms) in `connect.accepted` to override the hello timeout for that connection, and `parallelConnections: true` when it supports independent Client control sockets with the same identity and the selected Host supports multiple logical connections. Absence means Clients must use sequential attempts. This is a Server-to-Client extension; Host frames, SDP and ICE payloads remain unchanged. Each attempt owns its own `connectionId`, authorization and ICE budget. Never send two offers on one logical connection or bypass membership/peer authorization.

Web automatic mode and Desktop Client prepare a direct-only connection (STUN, no TURN) and, after the Gateway confirms concurrency support, a TURN-only connection on a second control socket. The direct priority window is 3 seconds from the start of direct RTC negotiation, not from opening the control socket. A ready direct path wins immediately. A ready TURN waits until that window expires or direct fails. If TURN is not ready when the window expires, direct remains eligible. Each RTC attempt follows the Server WebRTC fallback timeout (the per-connection snapshot overrides the hello default). The selection watchdog initially allows 25 seconds including control authorization and ICE configuration retrieval; each attempt may extend it once, at actual RTC startup, to preserve that configured RTC budget. Repeated startup notifications cannot extend it. At the watchdog deadline use a ready TURN or close the provisional connections and try Relay. A candidate control timeout or transient socket failure only fails that candidate; authorization/protocol failures remain terminal. Relay attachment and the winner's Noise handshake retain their own deadlines.

Only the selected connection starts Noise and subsequent business RPCs. Close losers before handing off business traffic; cancellation, late readiness and closed standby paths must never select a retired connection. Authentication/protocol failures stop startup rather than silently retrying as ICE failures. Losing a selected established path uses existing reconnect behavior, not replay of business mutations. An old Gateway remains on direct → TURN → Relay; deployed Hosts supporting concurrent connection IDs need no new protocol.

### Optional in-band live transport upgrade (`remote.transport.upgrade.v1`)

The shared `rpcMethods` enum and the Host router use the same list of five upgrade methods. The Host validates their parameters using the [transport upgrade schemas](../packages/protocol/src/transport-upgrade.ts).

When the Host advertises `remote.transport.upgrade.v1` in `harness.transport.describe`, a Client that completed its authenticated Noise IK session immediately over Relay may negotiate higher-tier WebRTC DataChannels (`TURN -> P2P -> LAN`) in-band without rotating Noise keys, resetting stream subscriptions, or altering the Relay Server:

- **Direct-first establishment**: Mobile automatic connections negotiate WebRTC before Noise authentication and initial history/catalog reads. LAN-capable routes must not skip direct negotiation through `relayFirst`. Relay carries business data only after direct negotiation fails (or when explicitly selected). After Relay fallback, a capable Host may be upgraded in-band without repeating initial reads. Initial unsequenced WebRTC connections do not enter the sequenced upgrade path.
- **RPCs & events**: `remote.transport.upgrade.offer` (`{ attemptId, sdp } -> { attemptId, sdp }`), `remote.transport.upgrade.ice` (`{ attemptId, candidate } -> { ok: true }`, with responder trickle ICE emitted as `remote.transport.upgrade.ice` event), `remote.transport.upgrade.activate` (`{ attemptId, transport?, previousLegEndCounter? } -> { activated, mode, previousLegEndCounter? }`), `remote.transport.upgrade.drain` (`{ attemptId, previousLegEndCounter } -> { ok: true, drained?: boolean, previousLegEndCounter? }`), and `remote.transport.upgrade.abort` (`{ attemptId? } -> { ok: true }`).
- **Authoritative Host path verification**: Tier promotion (`Relay < TURN < P2P < LAN`) strictly trusts the Host's own verified ICE candidate-pair telemetry (`connectionDetails().mode`); client hints never elevate a lower-tier path into `LAN` or `P2P`.
- **Two-phase switchover commit & backward compatibility**: During `remote.transport.upgrade.activate`, the Host verifies the candidate DataChannel (with a connection budget strictly shorter than the Client's RPC deadline) and enters a pending-confirmation state without switching its outbound carrier or binding tunnel teardown to the candidate DataChannel. The `activate` response travels on the current healthy carrier. Once the Client receives `activated: true` and irreversibly switches its outbound leg, it sends `remote.transport.upgrade.drain` over the new DataChannel. Upon receiving `drain` over the confirmed new leg, the Host adopts the new DataChannel, switches outbound traffic, binds disconnect teardown, and returns its `previousLegEndCounter` in the `drain` response (Clients continue accepting `previousLegEndCounter` from `activate` for older Hosts). If the Client's `activate` RPC times out before switching, closing the candidate DataChannel only disposes the pending candidate without tearing down the healthy session or splitting Noise counters.
- **Sequenced framing, watermark draining & bounded reorder**: Upgraded DataChannel frames prepend a 12-byte big-endian sequence header (`'DSHU' || uint64 noiseCounter`) before RTCH chunking. Both endpoints buffer out-of-order frames in `SequencedCiphertextReorderBuffer` (bounded by 256 frames, 4 MiB total bytes, and a 5 s gap timeout). The Host drains superseded legs until `Host.receivingCounter >= clientPreviousLegEndCounter` and returns `drained: true` on `remote.transport.upgrade.drain`; the Client retires a superseded leg early only once both `Client.receivingCounter >= hostPreviousLegEndCounter` and the Host confirms `drained: true` (bounded by a 12 s fallback deadline for older Hosts or dropped drain replies). Upgrade failure before the Client switches outbound keeps the current carrier intact; DataChannel loss after switchover commit closes the tunnel so normal reconnect recovery runs.

### DSH Web browser handoff

A Host with a mounted DSH Web app and compatible browser authentication advertises
`dsh.web.v1` in `harness.transport.describe`. On the authenticated Noise connection,
`dsh.web.open({})` returns `{ url, browserGrant, expiresAt }`. The Host identifies the
Client from the authenticated peer. The HTTPS URL is the tunnel origin root and
`expiresAt` is the grant redemption deadline in Unix milliseconds.

Android and iOS submit `browserGrant` as a URL-encoded form field in a top-level
`POST /__remote/session` in their WebView. The Worker consumes the grant once,
sets its host-only session cookie, and redirects with 303 to `/`.
`dsh.web.close({})` closes the active lease for that Noise connection.
The Host checks authorization at least every 15 seconds while connected and
before reconnecting the allocated tunnel. The official DSH application cookie
stays in Host memory and authenticates the local upstream.

A Host that supports this handoff advertises `dsh.web.service.v1` even when its local port list is empty.
The Client obtains the authorized ports with `loopback.call({op:"describe"})`.
On that connection, `dsh.web.open({port})` uses the same allocation and one-time
browser handoff for HTTP/WebSocket at `127.0.0.1:<port>`. The Host accepts only
locally authorized ports, applies the same origin and control-path checks, and
strips cookies and authorization headers before proxying. The service uses the
same per-peer lease and close method. Removing the port revokes the service lease.

### DSH Web LAN handoff

The authenticated `harness.transport.describe` response may include `sameLinkIpv6Endpoints`, a list of up to eight Host IPv6 endpoints formatted as the ICE address followed by a colon and its port. For each endpoint, the Host checks all confirmed nominated peers for a gateway-free kernel route and a matching IPv6 neighbor. A Client may display LAN if its selected direct ICE endpoint matches this list. The hint does not change wire transport selection or authorize a LAN handoff.

A Host advertising `sameLinkIpv6PairProbe: true` also accepts an optional `sameLinkIpv6Pair` object with `hostAddress`, `hostPort`, `peerAddress`, and `peerPort` taken from the Client's current direct ICE pair. When the native Host statistics hide the selected peer-reflexive address, the Host checks its selected local address and both ports, then checks the Client's reported IPv6 address against the local kernel route and neighbor table. A successful probe returns the matching Host endpoint in `sameLinkIpv6Endpoints` for display only.

A Linux Host advertising `dsh.web.lan.ipv6.v1` accepts `dsh.web.lan.direct.open({sameLinkIpv6Pair})` from IPv6-capable Clients. The Host revalidates the selected direct ICE pair, gateway-free route and neighbor before binding its selected IPv6 address. The grant URL uses a bracketed IPv6 literal. Bootstrap, HTTP and WebSocket requests must originate from the verified peer IPv6 address. The lease closes when the parent connection closes or when the selected pair or on-link validation changes.

With `dsh.web.lan.direct.v1`, `harness.transport.describe` also reports the optional boolean `dshWebLanReady`, reflecting listener readiness for the supplied sameLinkIpv6Pair, or IPv4 and loopback readiness when the pair is omitted. If a browser sees LAN but the Host reports false, it selects hostc. The capability itself remains stable across in-band transport upgrades. A Host advertising `dsh.web.lan.direct.v1` accepts `dsh.web.lan.direct.open({})` over the authenticated LAN Noise connection. The response contains a UUID `sessionId`, a canonical HTTP root `url` on the selected Host RFC1918 IPv4 or same-machine 127.0.0.1, with an ephemeral port, a 32-byte base64url `browserGrant` and Unix-millisecond `expiresAt`. The grant expires after 30 seconds and can be redeemed once.

The browser opens `/__remote/browser` and signals its opener with `dsh.web.ready`. The opener checks the window and exact origin before posting `{type: "dsh.web.grant", browserGrant}`. The landing page submits the grant to same-origin `POST /__remote/session`. WebViews can use the same form or present the grant as `X-DSH-Web-Grant` to `GET /__remote/session-bootstrap`. Redemption sets an HttpOnly session cookie. The Host checks the cookie before forwarding HTTP or upgrading WebSocket. Anonymous requests receive 401, including the two bootstrap HTML pages, which contain no application data. The upstream DSH credential stays on the Host.

Opening another session on this connection replaces the first. `dsh.web.lan.direct.close({sessionId})`, disconnect, expiry, or loss of LAN closes the listener and streams. Session lifetime is capped at 30 minutes after the grant deadline. HTTP and WS on the LAN are plaintext. Non-LAN connections and Hosts lacking the capability use the existing hostc flow.

### Attention Inbox 与零明文盲信号（`attention.signal.v1` / `attention.inbox.v1`）

当 Host 与 Server 在 `hello` / `hello.ack` 协商 `attention.signal.v1` 时，Host 可通过 Control WebSocket 发送零明文盲汇总帧 `host.attention.signal`；未协商该能力时不得发送，旧 Server 与旧 Client 保持原行为不变。

#### Control 帧：`host.attention.signal`

```json
{
  "v": 1,
  "id": "01K...",
  "type": "host.attention.signal",
  "timestamp": 1786000000000,
  "payload": {
    "digest": {
      "revision": 7,
      "pendingApprovals": 1,
      "pendingQuestions": 0,
      "runningSessions": 2,
      "completedUnread": 1,
      "urgentKind": "approval_needed",
      "urgency": "critical",
      "attentionToken": "0123456789abcdef0123456789abcdef",
      "updatedAt": 1786000000000
    }
  }
}
```

- `payload` 只允许唯一字段 `digest`，禁止包含 `connectionId`、`sessionId` 或任何自由文本。
- **零明文规则（`AttentionDigest`）**：`digest` 必须严格校验（`.strict()`），仅允许下列字段，任何额外字段（如 `title`、`prompt`、`sessionId`、`path`、`command`、`summary`）必须 fail-closed 拒绝：
  - `revision`：非负安全整数，在单次 Host 进程生命周期内单调递增。
  - `pendingApprovals`、`pendingQuestions`、`runningSessions`、`completedUnread`：整数 `0..99`（上限 `MAX_ATTENTION_COUNT = 99`）。
  - `urgentKind`：`'approval_needed' | 'question_needed' | 'turn_completed' | 'turn_failed' | 'clear' | null`。
  - `urgency`：`'critical' | 'normal' | 'silent'`。
  - `attentionToken`（可选）：必须匹配 `/^[a-f0-9]{32}$/`（128-bit 随机小写十六进制不透明令牌，严禁塞入 `sessionId` 或可读文本）。
  - `updatedAt`：非负安全整数（Unix epoch ms）。
- `AttentionDigest` 是唯一允许出现在 Control WS、`GET /api/v1/devices`、`GET /api/v1/devices/{id}`、`GET /api/v1/devices/{id}/presence`（可选字段 `attentionDigest`，缺省时完全兼容旧实现）、Server 可选盲 Webhook 与 APNs/FCM 唤醒负载（`push.wake.v1`，见 [server.md](server.md)）中的注意力元数据。

#### Noise 加密隧道 RPC（`attention.inbox.v1`）

当 Host 在 `harness.transport.describe` 中宣告 `attention.inbox.v1` 时，仅允许在已认证 Noise 加密隧道内调用下列方法（严禁暴露在 Control WS 或 Server REST）：

- `attention.list`（入参 `{}`）：返回 `{ revision, digest, items }`。`items` 最多 `64` 条（`MAX_ATTENTION_ITEMS`）；每条 `AttentionItem` 包含稳定去重键 `id`（≤256）、`backend`（`'harness' | 'codex' | 'acp' | 'ds-bot'`）、可选 `acpAdapter`（≤64）、`mode`（`'agent' | 'bot'`）、可选 `workspaceId`（≤256）与 `workspaceLabel`（≤160）、`sessionId`（≤256）、`sessionTitle`（≤160，`MAX_ATTENTION_TITLE_CHARS`）、`status`（`'waiting_approval' | 'waiting_question' | 'running' | 'failed_unread' | 'completed_unread'`）、可选 `summary`（≤120，`MAX_ATTENTION_SUMMARY_CHARS`）、可选 `detachedExpiresAt`（审批断线宽限截止 epoch ms）与 `updatedAt`。
- `attention.follow`（入参 `{ enabled?: boolean }`，默认 `true`；`enabled: false`、`attention.unfollow` `{}` 或连接断开停止推送）：返回初始 `{ revision, digest, items }`（`AttentionListResult`），并在当前认证连接上通过 `attention.follow.event` 事件持续推送 `AttentionFollowEvent`（`{ type: 'snapshot', revision, digest, items }` | `{ type: 'upsert', revision, digest, item }` | `{ type: 'remove', revision, digest, itemId }`）。
- `attention.resolveToken`（入参 `{ token }`，必须匹配 `/^[a-f0-9]{32}$/`）：在加密隧道内将盲令牌解析为 `AttentionTarget`（`{ kind: 'session', backend, acpAdapter?, mode, workspaceId?, sessionId, itemId? }`；令牌过期、已处理或不存在时安全降级返回 `{ kind: 'inbox' }`）。
- `attention.ackUnread`（入参 `{ itemIds: string[] }`，最多 64 项）：标记对应未读完成/失败条目已读，返回 `{ ok: true, revision }`。
- **确定性排序规则**：条目按状态优先级 `waiting_question (0) > waiting_approval (1) > running (2) > failed_unread (3) > completed_unread (4)` 排序，同优先级按 `updatedAt` 降序，再按 `id` 字典序升序。审批与问答动作仍必须通过既有加密隧道 RPC 执行，禁止在盲信号或推送通知层直接提交审批决策。

### Read-only workspace Git review (`workspace.git.read.v1`)

A Host that exposes read-only Git change inspection advertises `workspace.git.read.v1` in `harness.transport.describe`. The two read RPCs and the optional turn-list RPC run only over the authenticated Noise channel, resolve the session workspace root strictly from Host-side session authority (Harness, CodeX, or ACP; never a Client-supplied path), verify bidirectional gitdir ownership for linked worktrees/submodules (rejecting forged `.git` gitfiles, `--separate-git-dir` layouts without a host backlink, and external `.git` symlinks as `WORKSPACE_GIT_UNSAFE_REPO`), neutralize repository `filter.<name>.*`, disable partial-clone lazy fetch / network protocols (`GIT_NO_LAZY_FETCH=1`, `protocol.allow=never`, rejecting promisor/partial-clone configs), and never invoke write Git subcommands, external diff/textconv hooks, `core.fsmonitor`, or optional index locks (`--no-optional-locks`).

- **`workspace.git.status`**: `{ sessionId, scope?: 'all' | 'staged' | 'unstaged', turnId?: string }` (default `scope: 'all'`). Returns `{ isGitRepo, branch?, headShortSha?, hasHead, scope, turnId?, files, totalFiles, truncated, totalAdditions, totalDeletions }`. Non-Git workspaces and bare repositories return `isGitRepo: false` with an empty list. Returned paths are POSIX workspace-relative paths strictly inside the canonical workspace root (parent-repo prefixes are stripped, out-of-workspace rename origins are omitted, `.gitignore` rules are respected, and untracked symlinks are skipped). Responses are capped at 200 files (`WORKSPACE_GIT_MAX_FILES`) and 512 KiB of raw status output (`WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES`), setting `truncated: true` when bounded. When `turnId` is provided (and `workspace.git.turn.v1` is advertised), returns the bounded snapshot captured for that turn.
- **`workspace.git.diff`**: `{ sessionId, path?, scope?: 'all' | 'staged' | 'unstaged', contextLines?: 0..20, turnId?: string }` (default `scope: 'all'`, `contextLines: 3`). Validates `path` lexically (POSIX relative path without `..`, drive/ADS colons, backslashes, control chars, or leading `-`) and physically (non-symlink ancestor chain and non-symlink target inside the canonical root). Untracked non-ignored regular files are bounded-read directly without following symlinks and returned as standard Unified Diff text (or `isBinary: true`); ignored files return an empty diff. Responses are capped at 256 KiB (`WORKSPACE_GIT_MAX_DIFF_BYTES`) and 2,500 lines (`WORKSPACE_GIT_MAX_DIFF_LINES`) with `truncated: true` and `truncatedReason: 'max-bytes' | 'max-lines'`. When `turnId` is provided, computes the bounded unified diff for that turn without mutating `.git` or writing workspace temporary files.
- **`workspace.git.turns`** (`workspace.git.turn.v1`): `{ sessionId }`. Returns `{ isGitRepo, branch?, headShortSha?, turns }` listing Host-captured per-turn change summaries (`turnId`, optional `nativeTurnId`, `turnIndex`, `startedAt`, `endedAt`, `outcome`, `files`, `totalFiles`, `truncated`, `totalAdditions`, `totalDeletions`), capped at 32 turns (`WORKSPACE_GIT_MAX_TURNS`).
- **Execution & error boundaries**: Per-connection concurrency is bounded to 4 (`RATE_LIMITED`, `retryable: true`). Each RPC invocation shares a single 10 s call-level deadline (`RPC_TIMEOUT`, `retryable: true`) and active child processes are killed on peer disconnect (`WORKSPACE_GIT_CLOSED`). Errors use stable sanitized codes (`WORKSPACE_UNAVAILABLE`, `WORKSPACE_PATH_DENIED`, `WORKSPACE_GIT_UNAVAILABLE`, `WORKSPACE_GIT_UNSAFE_REPO`, `WORKSPACE_GIT_FAILED`, `WORKSPACE_GIT_CLOSED`, `RPC_TIMEOUT`, `RATE_LIMITED`) and never echo host paths or raw Git stderr.

### Read-only usage & quota overview (`usage.quota.v1`)

A Host that reports aggregated subscription quota windows and official account balances advertises `usage.quota.v1` in `harness.transport.describe`. The single read-only RPC runs strictly over the authenticated Noise channel; credentials, API keys, OAuth tokens, account emails, and account IDs never leave the Host.

- **`usage.quota.read`**: Params `{ forceRefresh?: boolean, sources?: string[] }` (strict schema; `sources` optional filter of 1..16 source IDs). Returns `{ fetchedAt, sources }` (`UsageQuotaSnapshot`, capped at 16 sources, 8 windows per source, 8 balance wallets per source).
- **Source contract (`UsageQuotaSource`)**: Each entry carries `{ id, provider: 'codex' | 'claude' | 'deepseek' | 'custom', backend?, kind: 'subscription' | 'balance', name, planLabel?, status: 'ready' | 'unconfigured' | 'auth_error' | 'rate_limited' | 'unavailable' | 'unsupported', windows?, credits?, balances?, fetchedAt?, stale? }`.
  - **Codex (`codex`)**: Reads official rate limits via the local Codex App Server `account/rateLimits/read` RPC (`primary` / `secondary` windows with `usedPercent`, `windowMinutes`, `resetsAt` in Unix ms, `planLabel`, and optional `credits`). Never reads `~/.codex` private storage directly.
  - **Claude (`claude`)**: When the Claude ACP backend is enabled, queries the local Claude CLI control interface (`get_usage`) for `five_hour`, `seven_day`, and scoped model windows without reading OS keychain or raw credential files directly.
  - **DeepSeek (`deepseek`)**: Reads official platform recharge and bonus wallets via the local Harness `account/getBalance` Typert endpoint (`deepseekAccount`), merging wallets by currency (`CNY` / `USD`, preserving both `toppedUpBalance` and `grantedBalance` even when recharge is empty).
- **Caching, cooldown & degradation**: Host maintains an in-memory per-source cache (60 s TTL), deduplicates concurrent in-flight reads, enforces a 15 s cooldown on `forceRefresh`, and never caches failed reads. When a refresh fails after an earlier successful read, Host may return the last good snapshot with `stale: true` rather than zeroing balances or quotas. Older Hosts without `usage.quota.v1` remain fully compatible and Clients degrade silently.
