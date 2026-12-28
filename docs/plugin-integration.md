# Host 插件接入指南

状态：最新 Server 账号授权契约；Plugin 已实现账号密码、主机匹配码、device token 隔离与账号派生 membership。

本文面向 DeepSeek Harness Host 插件开发者，描述插件如何登录账号、注册本机、保存凭证并连接 Remote Server。

## 1. 接入模型

Host 接入分为两层认证：

- **账号认证**：用户登录 Server，授权当前账号新增或恢复 Host。
- **设备认证**：Host 注册完成后获得独立的设备 access/refresh token，用于后台常驻连接。

账号 token 只用于注册 Host 和账号接口，不用于 WebSocket；设备 token 不可调用账号接口。Server 不保存设备私钥，也不执行 Harness 任务。

插件必须同时提供两种接入方式：

1. **账号密码接入**：插件登录账号后直接注册 Host；
2. **主机匹配码接入**：用户在已登录网页生成一次性匹配码，再把它输入插件。

两种方式最终得到相同的设备 token，后续刷新和 WebSocket 行为完全一致。主机匹配码只负责把一个 Host 接入账号；普通账号设备按 membership 派生连接授权；配对受限设备只取得显式绑定关系，见文末配对契约。

## 2. Server 地址

插件默认 Server：

```text
https://dsh.r2049.cn
```

同时允许用户输入自定义部署地址，例如：

```text
https://remote.example.com
```

独立 CLI 使用环境变量 `DSH_REMOTE_SERVER` 选择站点。登录、注册、查询状态、退出和重置身份时应指定与插件相同的地址。未设置时使用默认站点，地址无效时直接报错。

插件应将地址规范化为不带末尾 `/` 的 HTTPS origin。除显式开发模式外，不接受 HTTP。账号登录、Host 注册和 token refresh 使用配置的主站 origin。普通线路的默认入口如下：

```text
REST:      {serverUrl}/api/v1/...
WebSocket: wss://{serverHost}/ws/v1/connect
```

切换 Server 时，不得把旧 Server 的账号 token、设备 token、deviceId 或账号授权状态发送给新 Server。建议按规范化后的 `serverUrl` 隔离本地凭证和设备身份。

Host 在缓存未命中时向配置的 `serverUrl` 请求 `GET /api/v1/routing/host`，附带 `X-DSH-Shared-Gateway: 1` 表示支持共享节点。Client 按目标 Host 查询 `GET /api/v1/routing/hosts/{id}`。普通和 Pro 线路均使用 Server 下发的地址。跨站网关需要 HTTPS 和同主机、同端口的 WSS 路径 `/ws/v1/connect`。普通线路可带 `gatewayId`，客户端不根据 ID 推导域名。旧版普通线路省略端点时沿用配置地址。Host 按 Server 和设备在本地保存已验证的地址，忽略只有线路类型的旧缓存。桌面 Client 在当前身份的内存中按 Host 保存。两种线路都缓存 5 分钟，命中不续期。

Host 在 WebSocket 建连超时、网关不可达或收到 `1013 / rediscover gateway` 时使旧地址失效。即使删除本地缓存失败，当前进程也会跳过旧记录，直到成功保存新地址。认证刷新、恢复票据被拒、身份替换和限流本身不触发 Host 重新发现。已上线的 Host 断线后，首次自动重连若命中同一网关的缓存，Upgrade 超时为 10 秒。首次启动或重新发现后仍为 30 秒，Upgrade 成功后另给 hello 10 秒。

桌面 Client 建连时收到精确的 `1013 / rediscover gateway` 会结束该地址上的候选连接，清除对应 Host 的缓存。普通 ICE 协商失败仍按原有顺序尝试其他传输。Host 和桌面 Client 的自动重连均保留原有随机退避。

控制 WebSocket 和该连接的 TURN 凭据请求使用选中的 Gateway。身份、注册、设备查询及凭据刷新仍归属原 Server。线路改变后重新建立会话，旧 Gateway 的恢复票据仅可在原线路使用。

## 3. 账号登录

### 3.1 邮箱密码

```http
POST /api/v1/auth/login
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "用户密码"
}
```

成功响应：

```json
{
  "token": "web-account-jwt",
  "expiresAt": 1786000000000,
  "account": "user@example.com",
  "profile": {},
  "isAdmin": false
}
```

插件将 `token` 临时作为 `accountToken`。可以通过以下接口验证登录状态：

```http
GET /api/v1/auth/me
Authorization: Bearer <accountToken>
```

未注册用户需先在网页或插件 UI 中使用邀请码调用 `POST /api/v1/auth/register`。

### 3.2 OAuth 与扫码登录

客户端先匿名获取当前 Server 可用的 OAuth 列表：

```http
GET /api/v1/auth/oauth/providers
```

响应使用 `Cache-Control: no-store`，只包含已配置完整凭据的提供商，不返回密钥、token 或账号信息：

```json
{
  "items": [
    {
      "id": "google",
      "displayName": "Google",
      "startUrl": "/api/v1/auth/oauth/google/start",
      "qrStartUrl": "/api/v1/auth/oauth/qr/start?provider=google"
    }
  ]
}
```

`id` 是服务端定义的字符串，不是客户端枚举；按返回顺序展示 `displayName`。
入口 URL 是相对于所选 Server base URL 的 `/api/v1/auth/` 路径。
客户端必须拒绝外域、协议相对地址、控制字符和路径越界；不得根据已知提供商拼接入口。
新字段应允许向前兼容。空 `items` 表示暂无可用 OAuth，应保留邮箱密码登录。
`qrStartUrl` 缺省或为 `null` 表示不支持扫码，桌面插件只显示支持扫码的条目。

Web 登录打开 `startUrl` 并添加 `return_to=/app`。授权后回到同源
`/app?token=<accountToken>`。Android 可使用固定 App scheme `dshremote://oauth`；其他
外部 URL 或自定义 scheme 会被规范化为 `/app`，避免开放重定向。

桌面插件向所选条目的 `qrStartUrl` 发起 `POST`，Server 返回
`{ "qrId", "scanUrl", "expiresIn", "provider" }`。插件只把同源 `scanUrl` 编码成二维码，并轮询：

```http
GET /api/v1/auth/oauth/qr/{qrId}
```

结果为 `pending`、`complete`（含一次性 `token`）或 `expired`。手机授权后只显示完成页；
Web token 不进入二维码、手机回调 URL 或日志，并且只能由发起插件领取一次。
插件领取后立即用该 token 注册本机 device，再丢弃 web token。

旧的 `/oauth/status`、`/oauth/github/status`、`/oauth/google/status` 和各提供商
`start`/`callback` 接口继续兼容；`POST /oauth/qr/start` 省略 `provider` 时仍默认知乎。
未知 provider 返回 422，已支持但未配置的 provider 返回 503。
插件仅在列表接口返回 404 时回退查询旧的知乎/GitHub状态接口；网络故障、服务端错误和
无效列表必须显示错误与重试入口，不能假装可用。

插件 Remote 登录页在进入授权页面和 Server 切换时重新获取列表，仅展示可用方式。
中文依次为知乎、QQ、GitHub、Google、DSH Go、DS Bot、账号密码，其他语言前四项依次为 Google、GitHub、知乎、QQ。
默认选中首个可用的 OAuth 扫码方式，新增提供商按服务端顺序排在账号密码之前。
命令行使用 `ds-harness-remote login list` 查看可用条目，
随后通过 `login <id>` 登录。未指定 ID 时优先选择可用的知乎，否则选择首个扫码提供商。

新增 OAuth 需要在独立 Server 实现授权、回调与账号绑定，并在其 provider discovery 注册展示名称、入口、配置检查和扫码分发。部署服务端后，已接入列表
协议的插件会自动展示；新增提供商无需再次修改、构建或发布插件。现有旧插件需先更新一次。

账号 token 当前没有 refresh 接口；过期后需要重新登录。持有有效 device refresh token
的已注册 Host 后台运行不依赖账号 token。

## 4. 生成本机设备身份

首次接入某个 Server 时，插件在本机生成并安全保存：

- `deviceId`：UUIDv7 或 ULID；
- X25519 static identity key pair；
- `identityKey`：32 字节 X25519 公钥的无 padding base64url，通常为 43 字符。

私钥只能保存在本机安全存储中，禁止上传 Server、写日志或随诊断包导出。建议本地存储按 `serverUrl` 分区。

## 5. 注册 Host

### 5.1 方式一：账号密码直接接入

插件先按 §3.1 使用账号密码取得 `accountToken`，再注册 Host：

```http
POST /api/v1/devices/register
Authorization: Bearer <accountToken>
Content-Type: application/json

{
  "v": 1,
  "device": {
    "deviceId": "0198...",
    "name": "My Workstation",
    "role": "host",
    "platform": "darwin",
    "identityKey": "base64url-x25519-public-key",
    "clientVersion": "0.1.0"
  }
}
```

成功返回设备凭证：

```json
{
  "accessToken": "device-access-jwt",
  "accessTokenExpiresAt": 1786000000000,
  "refreshToken": "opaque-device-refresh-token",
  "refreshTokenExpiresAt": 1789000000000
}
```

重要行为：

- 缺少账号登录：`401 ACCOUNT_AUTH_REQUIRED`；
- 已有 Host 属于其他账号：`403 DEVICE_OWNERSHIP_REQUIRED`；
- 已有 deviceId 没有账号 owner：`403 DEVICE_OWNERSHIP_REQUIRED`，不允许继续使用，必须创建新的 device identity；
- 相同账号、deviceId 和 identityKey 可以重新注册；
- 相同 deviceId 不允许更换 role 或 identityKey。

注册成功后，`accountToken` 不应继续作为后台连接凭证。插件应安全保存设备 token pair。

### 5.2 方式二：主机匹配码接入

用户登录同一个 Server 的网页，在控制台“工作电脑”页面生成主机匹配码。网页实际调用：

```http
POST /api/v1/account/host-registration-codes
Authorization: Bearer <accountToken>
Content-Type: application/json

{}
```

响应：

```json
{
  "registrationId": "0198...",
  "code": "ABCD-EFGH",
  "expiresAt": 1786000000000
}
```

插件让用户输入该码，然后连同本机 Host descriptor 一次提交：

```http
POST /api/v1/devices/register-with-code
Content-Type: application/json

{
  "v": 1,
  "code": "ABCD-EFGH",
  "device": {
    "deviceId": "0198...",
    "name": "My Workstation",
    "role": "host",
    "platform": "darwin",
    "identityKey": "base64url-x25519-public-key",
    "clientVersion": "0.1.0"
  }
}
```

成功响应与 §5.1 相同，直接返回设备 access/refresh token。匹配码具备以下约束：

- 8 位、10 分钟有效、只能成功使用一次；
- 同一账号只保留一个有效匹配码，重新生成会立即作废旧码；
- Server 只保存独立域的 keyed hash，不保存明文；
- 只允许注册 `role=host`；
- 按账号限制生成频率，按来源 IP 限制尝试频率；
- `HOST_REGISTRATION_CODE_NOT_FOUND`：码不存在或格式无效；
- `HOST_REGISTRATION_CODE_EXPIRED`：码已过期；
- `HOST_REGISTRATION_CODE_CONSUMED`：码已被使用。

匹配码消费与 Host owner 写入在同一数据库事务中完成。插件收到超时或网络错误时，应先检查请求结果，不能盲目用同一码并发重试；明确收到未消费类网络错误时可串行重试一次。

### 5.3 Desktop Client 账号接入

Desktop Client 使用 §3.1 的账号密码取得临时 `accountToken`，再调用
`POST /api/v1/devices/register`，descriptor 使用 `role=client` 且不携带
`harnessVersion`。Client 不允许使用主机匹配码，不使用配对设备码；扫码设备配对是另一条独立流程。

注册成功后只保存 Client 自己的 device token。`GET /api/v1/devices` 返回同账号 Host
及 membership；Client 随后逐个调用 `GET /api/v1/devices/{hostDeviceId}` 获取 identity
key，并在本机固定该 key。相同 Host deviceId 的 key 发生变化时必须拒绝覆盖和连接。

### 5.4 同一安装自动持有 Host / Remote 身份

Desktop Plugin 没有用户可见的 Client 模式开关。Host runtime 常驻运行；用户首次打开
Remote 工作区入口时，插件按需准备独立的 Remote（协议角色仍为 `client`）身份。同一安装
只需首次完成任一角色的账号归属；准备尚未注册的另一角色时，插件使用当前角色的有效
device access token 调用：

```http
POST /api/v1/devices/register-owned-role
Authorization: Bearer <currentDeviceAccessToken>
Content-Type: application/json
```

body 使用 §5.3 相同的注册 envelope，但新角色必须拥有独立 deviceId 和 identity key。
Server 继承当前设备的 `owner_account` 并返回新角色自己的 token pair。之后 Host/Client
后续启动分别读取各自保存的凭据，不再注册。该接口不得接受相同 role、相同 deviceId、无账号
owner 的设备或其他 Server 签发的 token。

Host 与 Remote 必须使用不同 deviceId 和 identity key。Remote 主机列表应排除本机 Host
deviceId，避免用户把当前 Harness 连接回自身。

### 5.5 已有设备的重新授权（不新建登记）

设备 refresh token 过期后，普通账号登录默认会走 §5.1 注册流程；若 Server 已丢失该设备记录
（例如恢复旧备份），该流程会静默登记一个新设备，或对已撤销设备轮换本地身份，破坏其他客户端
固定的 Host 公钥。需要「只续期这个已有身份，否则停止」时使用独立接口：

```http
POST /api/v1/devices/reauthorize
Authorization: Bearer <accountToken>
Content-Type: application/json

{
  "v": 1,
  "device": {
    "deviceId": "0198...",
    "name": "Headless Linux Host",
    "role": "host",
    "platform": "linux",
    "identityKey": "base64url-x25519-public-key",
    "clientVersion": "0.6.12"
  }
}
```

该接口只接受已存在、未撤销且 `deviceId` / `role` / `identityKey` 完全匹配的记录；缺失返回
`404 DEVICE_NOT_FOUND`，已撤销返回 `403 DEVICE_REVOKED`，不匹配返回
`409 PEER_IDENTITY_MISMATCH`，成功响应与 §5.1 相同并保留原身份。插件必须 fail-closed：
Server 返回 `404 METHOD_NOT_FOUND`（旧版 Server）或代理的非协议 404 时报告
`REAUTHORIZE_UNSUPPORTED`，不得回退调用 `/api/v1/devices/register`，也不得修改本地
`device.json` / `device.key`。

无头 Host 可在本机使用 CLI 交互式重新授权（密码输入不回显，支持两步验证）：

```bash
DSH_REMOTE_SERVER=https://remote.example.com \
  ds-harness-remote reauthorize --email owner@example.com
```

支持 OAuth 扫码登录的 Server 也可用二维码重新授权已有身份（不会回退普通注册或轮换密钥）：

```bash
DSH_REMOTE_SERVER=https://dsh.r2049.cn \
  ds-harness-remote reauthorize --qr [provider]
```

CLI 只读取已有身份（`IdentityStore.loadExisting()`）；身份文件不存在或损坏时直接失败，不会
创建新身份。受限配对设备仍需使用原配对流程。成功后凭据经 `ServerCredentialStore` 加锁写入。
两步验证或扫码期间若其他进程更新了授权，本次续期停止，避免覆盖新凭据。已开启自动重连的 Host
若因 `ACCOUNT_AUTH_REQUIRED`、`AUTH_INVALID` 或 `TOKEN_EXPIRED` 暂停重连，会在检测到新凭据后
恢复上线。`4003 CONNECTION_REPLACED` 仍停止自动抢占。

## 6. 凭证保存和刷新

建议按以下结构保存，字段名仅供参考：

```json
{
  "serverUrl": "https://dsh.r2049.cn",
  "authorizationMethod": "account",
  "account": "user@example.com",
  "deviceId": "0198...",
  "deviceAccessToken": "...",
  "deviceAccessTokenExpiresAt": 1786000000000,
  "deviceRefreshToken": "...",
  "deviceRefreshTokenExpiresAt": 1789000000000
}
```

使用主机匹配码接入时，`authorizationMethod` 为 `host_registration_code`，响应不返回
账号名，因此本地 `account` 可以省略。该字段只用于展示接入状态，不参与 Server 鉴权。

刷新设备 token：

```http
POST /api/v1/auth/refresh
Content-Type: application/json

{
  "deviceId": "0198...",
  "refreshToken": "current-refresh-token"
}
```

Server 每次首次刷新都会轮换 refresh token。插件必须将整组新凭证原子落盘后再废弃旧值。按 [协议 §8.2](protocol.md#82-refresh)，刷新响应丢失可恢复尚未再次轮换、撤销或过期的直接后继；若恢复 pair 的 access 已过期，保存后用其 refresh token 继续正常轮换。过时 token 被拒绝但不会撤销当前有效凭据；旧版 Server 可能仍采用重用即撤销策略。不要并发刷新，同一设备应使用 single-flight/互斥锁。

Plugin 在凭据文件旁保存 `server-credentials.json.refresh-lock` 文件。文件内容为
`DSH_REFRESH_LOCK_V2`。它标记 V2 刷新队列，也阻止 0.6.3 创建同名目录锁。
每个刷新进程用独立 Holder 文件（`.holder-<pid>-<uuidV7>`）排队，不按时间抢锁。进程退出后，新进程清理已确认死亡的 Holder。
获得队列后，Plugin 重新读取凭据，再执行刷新和原子落盘。等待 15 秒后仍未入队时，
Plugin 返回 `SERVER_CREDENTIALS_BUSY`。进程状态不明时，Plugin 保留 Holder。
如果旧版在 `server-credentials.json.refresh-lock` 路径留下目录，Plugin 会报告
`SERVER_CREDENTIALS_LOCK_DIRECTORY`。先停止所有 Harness 实例，确认没有进程仍在使用该目录，
再将这一个旧锁目录移到凭据目录之外，重启 Host。正常的 V2 标记文件和凭据文件应保留。
Android / Termux 上，若 SELinux 拒绝创建硬链接（`EACCES` 或 `EPERM`），Plugin 会用 `wx` 排他创建 `0600` 占位文件，再原子重命名发布完整记录。其他进程等待占位完成，不按时间抢锁。若进程在发布 V2 标记前退出并留下空标记，须先停止所有 Harness 实例，再移走该空标记。

其他平台无法创建硬链接时，Plugin 返回 `SERVER_CREDENTIALS_LOCK_UNSUPPORTED`，停止自动重连。若文件系统支持硬链接，检查目录写权限后可手动重连。若 `DSH_HOME` 位于 HMFS/HMDFS 等无法创建硬链接或无法保留 `0600` 文件权限的文件系统，可通过 `DSH_REMOTE_STORAGE_HOME` 给 Remote 单独指定存储位置。

默认凭据根目录为 `$DSH_HOME/ds-harness-remote`（日志前缀统一为 `ds-harness-remote`；自定义 `IdentityStore.directory` 保持原路径）。默认目录迁移与刷新共用凭据树外的 `.ds-harness-remote-migration/` 闸门串行执行：迁移等待活跃刷新并清理死亡 Holder，识别队列写入留下的 `.tmp` 文件（这些文件不授予队列所有权）。迁移前只读全验旧 `remote` 目录白名单、设备公私钥配对、信任指纹与 Server scope 哈希；容忍 `trusted-peers.json.<pid>.<UUIDv7>.tmp` 及普通 `.DS_Store`/`desktop.ini`/`Thumbs.db`，拒绝 `._*`、符号链接、硬链接与未知文件。若目录 `rename` 失败（如权限、占用或跨文件系统），在凭据树外写入 `legacy-root.json` 固定原目录的 `dev/inode` 沿用，禁止合并覆盖或另建替代身份。
刷新失败日志只标记 `phase: credential_refresh` 与错误码，不记录响应正文或 token。

设置 `DSH_REMOTE_STORAGE_HOME` 时，使用工作区外、持久的本地目录绝对路径。目录须提前创建，归当前用户所有，POSIX 模式为 `0700`。所在文件系统须支持硬链接（Android 上述场景可用排他创建）、原子重命名和 `0600` 文件权限。Harness 自己的数据仍使用 `DSH_HOME`。

若已有 Remote 身份，先停止所有 Harness 和 Remote CLI 进程并备份。将 `DSH_HOME` 下已有的 `ds-harness-remote`（或由 Remote 使用的旧版 `remote`）和 `.ds-harness-remote-migration` 一起移到新目录下，保留目录名。若存在 `legacy-root.json`，跨文件系统移动会使原有 inode 记录失效。先核对它指向的旧目录确实是当前使用的 Remote 存储，再将旧根目录以 `ds-harness-remote` 为名移动，并将旧的 `legacy-root.json` 移出协调目录。若源文件系统曾固定私有文件模式为 `0660`，在目标文件系统上将这些 Remote 私有文件收紧为 `0600`。在启动 Harness 和运行 Remote CLI 时设置同一个 `DSH_REMOTE_STORAGE_HOME`。

此锁正式支持 Linux 单机本地 ext4 和 XFS。WSL2 ext4.vhdx 用于开发和测试。
不要将 `DSH_HOME` 放在 NFS 或 SMB 共享目录。不要让两台主机共用凭据目录。
Windows Harness Host 的锁恢复仍待目标平台验证。Windows 上不明 PID 状态会保留锁。

升级时先停止所有 Harness Host 和 CLI 进程。确认旧进程退出后再启动新版。
旧版不能读取 V2 Marker。新版也不能接管旧版的活跃目录锁。
如需降级到 0.6.3，优先恢复升级前的完整 `$DSH_HOME` 备份。
没有备份时，先停止全部进程并备份当前 `$DSH_HOME`。
然后检查每个 `server-credentials.json.refresh-lock*` 文件，确认没有活跃 Holder。
删除 V2 Marker、Holder 和队列 `.tmp` 文件。将 `$DSH_HOME/ds-harness-remote`
改名为 `$DSH_HOME/remote`，再安装 0.6.3。不要同时保留两个根目录。
0.6.3 的凭据 schema 只接受 `account`、`host_registration_code` 和 `owned_device`。
如凭据使用新字段，保留备份并在 0.6.3 中重新授权。0.6.3 不能直接读取这些凭据。

同一 deviceId 只保留一个控制连接。收到 `4003` 时 Plugin 进入 `CONNECTION_REPLACED`
并停止自动重连；同时运行的 Host 应使用独立 `DSH_HOME` 并分别授权。
收到 `4002` 时，Plugin 使用被拒绝的 access token 对照锁内最新凭据，必要时刷新，
随后重试握手一次；新凭据仍被拒绝时停止恢复，成功完成握手才重置恢复预算。

建议在 access token 到期前 60 秒刷新。收到 `TOKEN_EXPIRED` 可刷新后重试一次；收到 `AUTH_INVALID` 或 `DEVICE_REVOKED` 应停止自动重试，清理设备凭证并提示用户重新登录/接入。

用户随后在 Remote 登录界面使用账号密码重新授权时，Plugin 会把这次显式登录视为新的授权边界：若原
`deviceId` 已被 Server 移除，则先轮换本机 identity、重建 Host 控制连接，再用刚取得的账号 token
注册新设备。这样不需要先进入设置页执行一次完整退出；后台连接仍保持 fail-closed，不会自行抢占或恢复被移除的设备。

## 7. 建立 WebSocket

连接：

```text
wss://dsh.r2049.cn/ws/v1/connect
```

自定义 Server 则从 HTTPS origin 派生 `wss` URL。access token 必须放在首个 `hello` frame 中，禁止放在 URL query：

```json
{
  "v": 1,
  "id": "0198...",
  "type": "hello",
  "timestamp": 1786000000000,
  "payload": {
    "role": "host",
    "deviceId": "0198...",
    "accessToken": "device-access-jwt",
    "protocols": [1],
    "clientVersion": "0.2.9",
    "harnessVersion": "0.1.0-rc.8",
    "capabilities": ["transport.p2p", "transport.turn", "transport.relay"]
  }
}
```

Host 在启动时从当前运行入口定位 `@deepseek-ai/dsh`
运行包读取版本：CLI 入口位于该包根目录之下，沿入口祖先链查找；0.2.0 Desktop 由
`app.asar` 内的 `@deepseek-ai/dsh-desktop-host` 入口拉起、Harness 包是其兄弟目录，则按入口的
模块作用域解析 `@deepseek-ai/dsh/package.json`。读取成功时，Host 在设备注册
descriptor 和首次 `hello` 中作为 `harnessVersion` 上报。读取都失败时省略字段，不能
阻止控制连接。Server 对缺失字段保留已有值。

连接建立后 5 秒内未发送合法 `hello` 会被关闭。成功响应 `hello.ack`：

```json
{
  "v": 1,
  "id": "0198...",
  "type": "hello.ack",
  "timestamp": 1786000000000,
  "payload": {
    "protocol": 1,
    "serverVersion": "0.1.0",
    "connectionSessionId": "0198...",
    "heartbeatIntervalMs": 25000,
    "maxControlFrameBytes": 65536,
    "maxRelayFrameBytes": 1048576,
    "capabilities": ["transport.relay"]
  }
}
```

Server 会发送 `ping`，插件必须及时返回相同 nonce 的 `pong`。同一 deviceId 建立新 WebSocket 时，旧连接会以 `4003 CONNECTION_REPLACED` 关闭，因此插件内部也应保证只有一个连接管理器。

当前 Host 从 `reconnect.initialDelayMs` 开始指数扩大重试窗口，每次在窗口的 50%–100% 内随机等待，窗口不超过 `reconnect.maxDelayMs`；默认首次 2–4 秒、上限 30 秒，连续在线 5 秒才重置计数，控制恢复循环另见[恢复契约](design/control-recovery.md)。认证失败时先刷新设备 access token；设备被撤销时停止重连。

## 8. 账号授权与连接事件

Web 或其他客户端使用同一个账号登录并注册 `role=client` 后，Server 会自动为它与该账号下的 Host 建立授权边。这条普通账号路径不使用设备码；配对受限设备仍按独立配对契约确认和授权。

Client 发起 `connect.request` 且 Host 在线时，Host WebSocket 收到：

```json
{
  "v": 1,
  "id": "0198...",
  "type": "connect.incoming",
  "timestamp": 1786000000000,
  "payload": {
    "connectionId": "0198...",
    "clientDeviceId": "0198...",
    "clientIdentityKey": "base64url-x25519-public-key",
    "authorization": "account",
    "preferredTransports": ["lan", "p2p", "turn", "relay"]
  }
}
```

插件只接受 `authorization: "account"`，并校验 `clientDeviceId`、`clientIdentityKey` 与字段格式。随后使用 Host device token 调用 `GET /api/v1/devices/{clientDeviceId}`，确认返回的 role、membership 和 identity key 与事件完全一致；本机已有相同 deviceId 但 key 不同则 fail closed。验证通过后把 descriptor 写入本机 pinned trust，无需弹出人工确认窗口，即可进入安全握手。

`clientIdentityKey` 是本次端到端安全握手的远端静态公钥。插件必须把它绑定到该 `connectionId`，握手期间或连接建立后都不得被替换。Client 同样通过 `GET /api/v1/devices/{hostDeviceId}` 获取并固定 Host 的 `identityKey`。Server 只路由密文，不能替代端到端密钥校验。

Host 必须按 `connectionId` 同时维护来自不同 `clientDeviceId` 的安全通道和对应 Harness bridge（Typert Remote）；
手机 Web 与电脑 Web 等不同设备可以同时在线。每个连接独立计算 pending RPC 和 stream 上限，
其 stream frame 只返回原连接。同一 `clientDeviceId` 重连时只替换该设备的旧连接，不影响其他
Client。

Server 通过原有 `error` frame 的可选 `payload.connectionId` 关闭单条逻辑连接。字段存在时
插件只清理对应 tunnel、RPC router 与原生流，Control WebSocket 和其他 Client 保持在线；字段
不存在时沿用原来的 Control/操作级错误处理。为兼容旧插件，Server 对低于 `0.2.13`、未上报
或版本格式无效的 Host 保持 last-client-wins，不会同时下发多个 Client connection。

## 9. 账号设备查询

使用账号 token 查询当前账号拥有的 Host：

```http
GET /api/v1/account/devices
Authorization: Bearer <accountToken>
```

响应中的每个 Host 都包含 `deviceId`、名称、平台、版本、`lastSeenAt` 与
`online`。`online` 表示当前是否有该 Host 的 WebSocket 连接，可直接用于网页或
插件的主机状态展示。

该接口用于插件登录后的设备恢复/展示，不替代本机私钥。若 Server 返回某个 Host，
但本机没有对应私钥，插件不能冒充或自动认领该设备，应创建新的 device identity。

托管与自部署 Server 均支持以下接口。网页管理可使用账号凭据，移动端使用已授权的 Client 设备凭据修改本账号的 Host 名称。

```http
PATCH /api/v1/account/devices/{deviceId}
Authorization: Bearer <accountToken-or-authorized-client-device-token>
Content-Type: application/json

{"name":"书房电脑"}
```

请求名称去除首尾空白，UTF-8 长度为 1–128 字节；成功响应包含服务端保存的 `name`。
Host 在线或离线均可修改名称，设备 ID、身份密钥和 membership 保持原值。
Android 使用已授权的 Client device token，不保存账号 token 或重新注册 Host；
服务端仍负责检查账号设备归属。改名请求失败时，移动端保留登录状态与编辑内容供重试。

## 10. 最小状态机

```text
NO_SERVER
  → CHOOSE_ENROLLMENT
      ├─ PASSWORD_LOGIN → ACCOUNT_AUTHENTICATED
      └─ ENTER_HOST_CODE → CODE_READY
  → DEVICE_REGISTERED
  → DEVICE_TOKEN_READY
  → WS_CONNECTING
  → ONLINE

access token expired → REFRESHING → WS_CONNECTING
AUTH_INVALID         → ACCOUNT_LOGIN_REQUIRED
DEVICE_REVOKED       → REVOKED（停止重连）
server changed       → NO_SERVER（切换到该 Server 独立的本地状态）
```

## 11. 日志与安全要求

插件日志不得包含：

- 账号密码、账号 token；
- device access/refresh token；
- X25519 private key；
- 尚未使用的主机匹配码；
- Noise handshake secret 或解密后的业务 payload。

可以记录经过截断或哈希处理的 deviceId、connectionId、错误码和连接阶段。生产环境必须校验证书，不允许“忽略 TLS 错误”。

## 最小自部署 Server

本仓库 `apps/server` 提供上述账号密码、设备注册/自有角色注册、刷新、设备详情、Control、WebRTC signaling/TURN credential 与 Relay API 子集。账号来自 `DSH_SERVER_ACCOUNT`，密码来自 `DSH_SERVER_PASSWORD`；WebRTC 的 STUN/TURN 由 `DSH_SERVER_STUN_URLS` / `DSH_SERVER_TURN_URLS` / `DSH_SERVER_TURN_SECRET` 配置，留空时仅使用 host candidate，设置 `DSH_SERVER_WEBRTC_ENABLED=0` 可在 `/ws/v1/connect` 禁用服务端 WebRTC 协调（完整禁止带内 WebRTC 升级还需 Host 插件或客户端配套支持）。配置自定义 Server 地址后选择账号密码登录。运行方法见 [README](../apps/server/README.zh.md)。

## Device pairing v1

扫码配对是独立的设备授权入口，电脑本机确认和手机接入要求统一维护在[设备配对协议](device-pairing-v1.md)。Host 接入时按 discovery 能力判断是否提供该入口，不复制另一套 API 或状态定义。

## 第三方插件双向二进制流

Host 插件在自己的 Cordis 上下文中注册处理函数。以下示例假定插件包名为 `notes`，两端分别注入 `dsHarnessRemote`、`dsHarnessRemoteClient` 服务。类型从 `ds-harness-remote` 导入，运行时无需再加载一份 Remote。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { PluginStreamHost, PluginStreamClient } from 'ds-harness-remote'

function register(ctx: Context, host: PluginStreamHost) {
  return host.registerPluginStream(ctx, 'notes/sync', async (stream, peerDeviceId) => {
    // peerDeviceId 来自当前认证连接。需要更细的业务权限时在这里检查。
    for (;;) {
      const chunk = await stream.read()
      if (chunk === null) return
      await stream.write(chunk)
    }
  })
}

async function exchange(ctx: Context, client: PluginStreamClient, deviceId: string, signal: AbortSignal) {
  const stream = await client.openPluginStream(ctx, deviceId, 'notes', 'notes/sync', signal)
  try {
    await stream.write(Uint8Array.of(0, 255))
    return await stream.read()
  } finally {
    stream.close()
  }
}
```

在 Host 本机「第三方插件授权」中单独开启 `notes · stream notes/sync`。注册返回注销函数，插件卸载时也会注销。Client 必须指定目标 Host 的设备 ID。旧版本缺少服务方法或能力时提示升级，不得改用当前选中设备、通用 RPC 或其他传输。

每个方向同时只允许一次读和一次写，写入按读取进度推进。一次大写入可拆成多块，业务消息边界由插件定义。持续双向传输时独立运行读写循环，避免双方同时等待大写入完成。读到 `null` 表示关闭，未完成的写入可能失败。处理函数退出、取消、注销、撤权或连接关闭都会终止流。监听 `stream.signal` 释放插件自有资源，禁止自动重发未确认数据。

## 跨账号 Agent 分享

Server 端要求见[协议 §9.1](protocol.md#91-跨账号-agent-分享可选)。先在 Host 安装并启用提供端插件，在「第三方插件授权」中允许 `dsh-agent-share · stream dsh-agent-share/sshDevice`。分享者用 Host 服务，接收者用另一账号下已登录的 Client 服务。类型从 `ds-harness-remote` 导入。

| Cordis 服务方法 | 本机控制方法 | 结果 |
| --- | --- | --- |
| `dsHarnessRemote.createAgentShareInvite()` | `agentShare.invite` | 一次性码和过期时间 |
| `dsHarnessRemoteClient.acceptAgentShareInvite(code)` | `agentShare.accept`，payload 为 `{code}` | 绑定本机 Client 的 Grant |
| `dsHarnessRemote.createdAgentShares()` | `agentShare.created` | 本 Host 的有效授权数组 |
| `dsHarnessRemoteClient.receivedAgentShares()` | `agentShare.received` | 本 Client 的有效授权数组 |

本机控制使用现有 loopback `POST /ds-harness-remote/{方法}` 和 client-request 信封。请仅向预期接收者传递邀请码，超时先查授权列表。撤销在 Server 管理页操作。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { AgentShareClient } from 'ds-harness-remote'

async function openSharedAgent(ctx: Context, client: AgentShareClient, hostId: string, signal: AbortSignal) {
  const host = (await client.devices(signal)).find(d => d.deviceId === hostId && d.authorization === 'agent-share')
  if (!host?.online) throw new Error('Shared Host unavailable')
  return client.openPluginStream(ctx, host.deviceId, 'dsh-agent-share', 'dsh-agent-share/sshDevice', signal)
}
```

`devices()` 兼容同账号设备，分享条目有 `grantId`、`expiresAt`，无 membershipId。普通工作区、模型借用和 Remote Tools 不使用分享条目。流关闭后释放本机资源，禁止自动重放 SSH 输入。
