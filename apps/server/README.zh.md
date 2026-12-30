# 自部署 Server

[English](README.md) · **中文**

单账号 Remote Server，支持 WebRTC（LAN / P2P / TURN）与端到端加密 Relay，环境变量配置账号密码，Web 提供首页、登录和设备状态页。Server 不包含在 Host 插件 bundle 中，需要单独部署。

当前版本定位为继续维护的最小自部署 Server。完整 Server Web 的产品形态仍在调整，暂不承诺在本仓库开源当前或未来的完整站点。

可选的[独立 Relay 部署指南](../../relayserver/README.md)说明如何将中继流量转移到自己的节点，无需修改 Host 和 Client。

## 自部署页面

首页地址是 `/`，点击“开始使用”进入登录页；登录成功后进入 `/app/remote` 设备列表。Host 和客户端都填写同一个 Server 地址，并使用相同的账号密码登录。设备凭据由 Server 保存，Web 登录会话使用 HttpOnly Cookie。

设备列表可改动设备名称，也可撤销不再使用的设备（`DELETE /api/v1/account/devices/:id`，需 Web 登录会话）。撤销后该设备立即从列表消失、原有 access/refresh 凭据全部失效，设备记录保留为已撤销状态（同一 `deviceId` 不能再用原密钥或新密钥重新登记）；设备侧收到 `DEVICE_REVOKED` 后会清除本地凭据，重新登录即轮换新身份重新登记。

## 扫码配对与升级

[扫码配对](../../docs/device-pairing-v1.md)默认开启。需要关闭时在 `.env` 中设置 `DSH_SERVER_DEVICE_PAIRING_ENABLED=0` 并重新创建容器。关闭后会清除配对恢复记录，已授权设备仍需单独解绑。

每个实例只有一个 Web 登录账号（`DSH_SERVER_ACCOUNT`），可以配对多台设备。扫码时，Host 和手机至少有一台已在该账号下登记且未被撤销。如果两台都是新设备，请先在任一端登录该账号并登记设备，再扫码。每次确认只授权本次配对的两台设备。单独解绑后须重新扫码确认，普通登录不会恢复关系。

自部署 Server 不再创建独立的 `device_only` 账号。升级后保留这类旧设备的身份记录，但旧凭据不能继续使用，设备也不会自动转入部署者账号。

**升级前停服并备份数据卷。** 首次启动自动将状态文件升级至 v2，旧版 Server 无法读取。回滚需停服并恢复升级前备份。不要手工修改版本号。恢复备份会还原当时的授权和撤销状态。

单进程 Server 将短期配对记录加密保存在状态文件中，密钥由配置密码独立派生。保持账号和密码不变时，重启后可在原有期限内继续配对或取回同一份凭据。换密码会清除恢复记录并使原设备令牌失效。

## 刷新响应丢失恢复

刷新成功但响应丢失时，重试旧 refresh token 会返回同一组后继凭据，Server 重启后也可恢复。恢复要求旧凭据仍在有效期内，后继再次轮换、撤销或过期时也会停止恢复，不延长任何 token 的生命周期。若恢复的 access token 已过期，可用恢复的 refresh token 再次轮换。更早的旧 token 会被拒绝，但不撤销当前有效凭据。

已有设备数据保持兼容。升级前已经消耗的 token 没有恢复元数据，无法恢复；已撤销或过期的凭据仍需重新登录。仅更新 Plugin 不会增加此 Server 行为。恢复元数据不保存明文 bearer token，详见 [刷新协议](../../docs/protocol.md#82-refresh)。

## 无头 Host 重新授权

Headless Host 的 refresh token 过期后，可用已有身份重新取得设备凭据而不登记新设备：

```http
POST /api/v1/devices/reauthorize
Authorization: Bearer <webAccountToken>
```

请求 body 与 `/api/v1/devices/register` 相同；Server 仅在该 `deviceId` 已存在、未撤销且 `role` /
`identityKey` 完全匹配时签发新 token pair，并保留原身份，使已配对客户端继续信任原公钥。
记录缺失返回 `404 DEVICE_NOT_FOUND`，已撤销返回 `403 DEVICE_REVOKED`，身份不匹配返回
`409 PEER_IDENTITY_MISMATCH`，均不会创建新设备。旧版 Server 返回 `404 METHOD_NOT_FOUND`，
插件会 fail-closed 报告不支持而不会回退普通注册。

本机可直接运行：

```bash
DSH_REMOTE_SERVER=https://remote.example.com \
  ds-harness-remote reauthorize --email owner@example.com
```

命令只为已有 Host 身份更新凭据，保留设备名称和版本信息。已启用自动重连、正在等待凭据的 Host 会在成功后恢复上线，其他情况请启动或重启 Harness 实例。详见
[Host 插件接入指南](../../docs/plugin-integration.md#55-已有设备的重新授权不新建登记)。

## Docker 部署

使用官方最新版镜像（`latest`）：

```text
ghcr.io/liguobao/ds-harness-remote/server:latest
```

```bash
cd apps/server
cp .env.example .env
# 编辑 .env，设置账号、密码和访问地址
docker compose pull server
docker compose up -d --no-build server
```

打开 <http://localhost:8080>。设备凭据保存在 `server-data` 卷；停止使用 `docker compose down`。

更新到最新发布的镜像，在同一目录执行（保留 `.env` 和现有数据卷）：

```bash
docker compose pull server
docker compose up -d --no-build server
```

`latest` 指向最近一次 Tag 工作流发布的镜像，不跟随 main 分支。若要从当前源码自行构建，执行 `docker compose up -d --build server`。

若镜像启动时无法解析 `@ds-harness-remote/protocol`（旧镜像为 `@dsh-remote/protocol`），更新源码后执行 `docker compose build --no-cache server && docker compose up -d server`。镜像显式包含 protocol 编译产物，并在构建阶段校验 Server 的模块加载；重建会保留数据卷。

GitHub Tag 工作流发布包含 `linux/amd64` 和 `linux/arm64` 的多架构生产镜像，拉取时 Docker 自动选择匹配的架构。生产环境应使用 HTTPS 反向代理，不要直接把 Node 监听端口暴露到公网。

### 页面白屏或静态资源返回 403

`DSH_SERVER_PUBLIC_URL` 必须与浏览器实际访问的 origin 一致，包括 `http` / `https`、域名和非默认端口；不要填写容器内部地址或页面路径。例如通过 `https://remote.example.com` 访问时，在 `.env` 设置：

```dotenv
DSH_SERVER_PUBLIC_URL=https://remote.example.com
```

修改后执行 `docker compose up -d --force-recreate server`；仅 `docker compose restart` 不会更新环境变量。使用预构建镜像时可加 `--no-build`。保留现有数据卷，不要执行 `down -v`。

如果 JS/CSS 返回 403，且响应 JSON 中为 `AUTH_INVALID`，优先核对上述配置与请求的 `Origin`。Server 在静态资源处理前执行 origin 校验；因此首页可能打开，JS/CSS 却被拒绝，浏览器随后报告 MIME 为 `application/json` 并白屏。不要通过修改 MIME 或删除 origin 校验来绕过。若响应来自反向代理，则检查代理访问规则；代理应保留浏览器原始 `Origin`。

源码 Docker 构建报 protocol 入口无法解析时，也检查文件权限（`ls -ld packages/protocol packages/protocol/package.json`）。镜像会规范化发布文件的读取/目录遍历权限，并在最终 `node` 用户下校验模块加载。

## 本地启动

需要 Node.js 22、pnpm 9.15.4。在仓库根目录执行：

```bash
pnpm install
pnpm --filter @ds-harness-remote/protocol build
pnpm --filter @ds-harness-remote/server build
cp apps/server/.env.example apps/server/.env
```

编辑 `apps/server/.env`，设置账号和至少 12 字符的密码，然后启动：

```bash
cd apps/server
node --env-file=.env dist/main.js
```

打开 <http://localhost:8080>。Host 和客户端填写同一 Server 地址，使用同一账号密码登录。建议账号使用邮箱格式，以兼容现有客户端。

| 环境变量 | 用途 / 默认值 |
| --- | --- |
| `DSH_SERVER_ACCOUNT` | 必填，登录账号 |
| `DSH_SERVER_PASSWORD` | 必填，至少 12 字符 |
| `DSH_SERVER_PUBLIC_URL` | 浏览器访问地址，默认 `http://localhost:8080` |
| `DSH_SERVER_HOST` | 监听/端口映射地址，默认 `127.0.0.1`；局域网设为 `0.0.0.0` |
| `DSH_SERVER_PORT` | 默认 `8080` |
| `DSH_SERVER_DATA_FILE` | 默认 `data/state.json`，相对启动目录 |
| `DSH_SERVER_TRUSTED_PROXY_IPS` | 受信任反向代理 peer IP 列表，逗号分隔；留空（默认）时忽略转发 IP |
| `DSH_SERVER_P2P_ENABLED` | 独立信令服务，默认 `0`。仅设为 `1` 时开放 `/ws/v1/p2p` |
| `DSH_SERVER_WEBRTC_ENABLED` | 主连接 `/ws/v1/connect` 的 WebRTC，默认 `1`。设为 `0` 时关闭服务端 WebRTC 协调并声明仅 Relay（完整禁止带内 `remote.transport.upgrade.v1` 升级还需配套新版 Host 插件或客户端），不改变独立 `/ws/v1/p2p` 接口 |
| `DSH_SERVER_STUN_URLS` | 下发给 Host/Client 的 STUN URL，逗号分隔；留空（默认）时只使用 host candidate |
| `DSH_SERVER_WEBRTC_FALLBACK_TIMEOUT_MS` | 在 `hello.ack` 下发的 WebRTC 回退超时提示，单位毫秒（整数 1–2147483647）。留空时，仅支持直连 WebRTC 的握手下发 3000，其余下发 12000。实际等待时间由客户端按自身规则决定。 |
| `DSH_SERVER_TURN_URLS` | TURN URL，逗号分隔；必须同时配置 `DSH_SERVER_TURN_SECRET` 或 `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD` |
| `DSH_SERVER_TURN_SECRET` | coturn REST API 共享密钥；不会下发给客户端 |
| `DSH_SERVER_TURN_USERNAME` | 无法使用共享密钥的部署的静态 TURN 用户名；与 `DSH_SERVER_TURN_SECRET` 互斥 |
| `DSH_SERVER_TURN_PASSWORD` | 静态 TURN 密码；必须与 `DSH_SERVER_TURN_USERNAME` 同时配置 |
| `DSH_SERVER_TURN_TTL_SECONDS` | TURN credential 有效期秒数，60–3600，默认 `300`（仅对短期凭据生效） |
| `DSH_SERVER_MAX_UPLOAD_BYTES` | 可选的 TURN/Relay 文件传输上限（字节，1–1073741824）。留空保持插件默认额度（20 MiB，会员 100 MiB）；LAN/P2P 仍由插件限制为 1 GiB。 |
| `DSH_SERVER_ATTENTION_WEBHOOK_URL` | 可选，零明文盲唤醒 Webhook 地址；留空（默认）关闭。仅允许 `https:` 或本机回环 `http://127.0.0.1` / `http://localhost` / `http://[::1]`，禁止内嵌用户名/密码且不跟随 HTTP 重定向 |
| `DSH_SERVER_DEVICE_PAIRING_ENABLED` | 设备扫码配对（`dsh-pairing-v1` / `fragment-ticket-v1`），默认 `1`。设为 `0` 时关闭 `/api/v1/device-pairing/*` 并不在 `/api/v1/auth/oauth/providers` 中声明配对能力 |
| `DSH_SERVER_REFRESH_SLIDING_ENABLED` | 默认 `0`，设备凭据自首次授权起固定有效 30 天。设为 `1` 后，每次成功轮换 refresh token 都从当时起续期 30 天。过期后不能续期。被盗凭据若持续使用，可能一直有效到设备撤销或达到总期限。 |
| `DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS` | 仅开启滑动续期时可选。填入 30 至 36500 的整数（如 `365`），从本次设备授权起限制续期总天数。留空表示不限。配置变更在轮换时生效，已签发凭据的期限不会被改写。 |

公网使用 HTTPS 反向代理，并将 `DSH_SERVER_PUBLIC_URL` 设为实际域名；代理需支持 `/ws/v1/connect` 的 WebSocket Upgrade，空闲超时大于 75 秒。

## 可选的独立 P2P 信令

默认关闭。只在需要为两个外部客户端提供打洞服务时，在 `.env` 中设置 `DSH_SERVER_P2P_ENABLED=1`，并让反向代理转发 `/ws/v1/p2p` 的 WebSocket Upgrade。此开关不影响原有 `/ws/v1/connect` 和 DSH 的 WebRTC、TURN、Relay。独立接口只使用 `DSH_SERVER_STUN_URLS`，留空时仅使用本机候选。浏览器的 Origin 必须匹配 `DSH_SERVER_PUBLIC_URL`。

此接口无需 DSH 登录。双方在 5 秒内发送 `{"type":"join","roomId":"…","deviceId":"…"}`。房间标识是双方约定的 32 字节随机值的无填充 base64url 编码，也可由共享密钥在本地派生。可选的 `deviceId` 为安装时随机生成的 UUID，省略时每次分配新标识。第一端收到 `waiting`，匹配后双方收到 `matched`、角色、会话 ID 和 STUN 配置。双方交换 `offer`、`answer` 和 `ice`，各发 `ready` 后关闭信令。房间最多保留 60 秒。房间匹配不验证身份，客户端应在传输业务数据前自行完成双向认证，切勿发送共享密钥。

沿用现有数据卷。每次加入向 `<DSH_SERVER_DATA_FILE>.p2p-devices.jsonl` 追加一条设备摘要和时间记录，每次信令结束向 `<DSH_SERVER_DATA_FILE>.p2p-connections.jsonl` 追加一条连接摘要。两份文件按会话 ID 关联，长期保留，不写入原始设备 ID、房间标识、IP、SDP 或 ICE。请按磁盘容量安排轮转。异常停机可能缺少结束记录。

## WebRTC 与 TURN

Server 协调与托管 Server 相同的四条路径：`LAN -> P2P -> TURN -> Relay`。

- 在已授权连接的两台设备之间转发 WebRTC `signal.offer` / `signal.answer` / `signal.ice`，并转发发起方的 `transport.selected`（包含对旧 Host 的 `lan -> p2p` 兼容降级）。
- 仅向正在建立的连接的两台设备签发短期 STUN/TURN 配置：`GET /api/v1/turn/credentials`。TURN credential 采用 coturn REST API：`username=<过期秒级时间戳>:<deviceId>`，`credential=base64(HMAC-SHA1(secret, username))`。
- `DSH_SERVER_MAX_UPLOAD_BYTES` 可覆盖 TURN/Relay 文件传输上限。Server 在 `connect.incoming` 中下发给 Host，Host 将生效值以能力声明给 Client，两端共同校验。留空保持原有 20 MiB / 会员 100 MiB 分档；LAN/P2P 不经过 Server，仍由插件限制为 1 GiB。
- Server 不读取也不解密业务流量：WebRTC 直接承载 Noise 密文，TURN 只转发 WebRTC 数据包，Relay 通过 WebSocket 转发密文。
- WebRTC/TURN 不可用时客户端会自动回退到加密 Relay。STUN 和 TURN 留空时，局域网设备仍可通过 host candidate 直连。在 `/ws/v1/connect` 关闭服务端 WebRTC 协调并下发 `webrtcEnabled: false`，请设置 `DSH_SERVER_WEBRTC_ENABLED=0`。由于 Server 盲转发 Noise 密文，完整禁止带内 WebRTC 升级（`remote.transport.upgrade.v1`）还需 Host 插件或客户端任一端升级到支持该门禁的版本（否则自动模式的移动端对旧版 Host 仍可能发起带内直连升级）。

需要单独部署 coturn，配置 `use-auth-secret` 且 `static-auth-secret` 与 `DSH_SERVER_TURN_SECRET` 一致，开放 TURN 端口（通常为 3478/UDP、TCP 以及 relay 端口段），并让 STUN/TURN URL 指向 Host 与 Client 都能访问的地址。HTTPS 反向代理只需承载控制 WebSocket 与 REST API，WebRTC/TURN 流量不经过它。

无法使用共享密钥的 TURN 部署可改设 `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD`（与 `DSH_SERVER_TURN_SECRET` 互斥，二者不可同时配置）；Server 会把静态凭据下发给连接参与方。优先使用 REST API 短期凭据——静态凭据在轮换前被所有连接共用。

### 反向代理下的限流

默认按 socket peer IP 限流并忽略 `X-Forwarded-For`。使用反向代理时所有连接都来自代理，全部客户端会共用 240/min 的 API 限额和 20/min 的登录限额。将 `DSH_SERVER_TRUSTED_PROXY_IPS` 设为受信任代理 peer IP 的逗号分隔列表，即可按真实客户端 IP 分别限流：

```dotenv
DSH_SERVER_TRUSTED_PROXY_IPS=172.18.0.2,2001:db8::2
```

只接受纯 IPv4 / IPv6 字面量；端口（`10.0.0.1:8080`）、CIDR 网段（`10.0.0.0/8`）和域名会在启动时报错，也不会默认信任任何私网网段。IPv4-mapped IPv6（`::ffff:127.0.0.1`）会规范化为 `127.0.0.1`，两种写法匹配同一条配置。

来自受信任 peer 的请求必须带且仅带一个 `X-Forwarded-For` 头，且值为单个 IP 字面量。缺失、重复、逗号分隔多 IP、`IP:port` 或域名都会返回 HTTP 400 `INVALID_MESSAGE`。其他 peer 的请求一律按 socket IP 处理，客户端无法自行伪造该头来冒充别的地址。

受信任代理必须**覆盖** `X-Forwarded-For` 为真实客户端 IP（不要追加或透传客户端自带的值），并且 Server 端口不能直接暴露到公网，否则信任边界会被绕过。在 Docker 中应填写代理**在 Server 容器内看到的地址**（可用 `docker network inspect <网络名>` 查看），不是 `127.0.0.1`：容器内该地址是 Server 自身。WebSocket 连接和共享同一公网 NAT IP 的客户端仍按同一 IP 共享限额。

修改后执行 `docker compose up -d --force-recreate server`；`docker compose restart` 不会重新加载环境变量。

## 功能

- 支持设备注册、凭据刷新、设备发现、Control、WebRTC LAN/P2P/TURN 协调与端到端加密 Relay。
- 单进程运行；持久化保存 `data` 目录。重启后设备凭据保留，Web 需重新登录；修改密码后设备需重新授权。

验证：`pnpm --filter @ds-harness-remote/server test`。真实跨机与长期连接仍待回归。UI 复用来源见 [web/UPSTREAM.md](web/UPSTREAM.md)。

## 常见问题

### 会开源当前的完整 Server Web 吗？

暂不考虑。Server Web 的产品形态我还在调整，后续会按实际思路继续演进；当前仓库只承诺维护上面介绍的最小自部署版本。

### 为什么没有多账号、完整 membership 和 Remote Web？

这些能力本身实现门槛不高，但不同用户会有不同的场景和取舍，建议按自己的需求修改。Remote Web 稳定后，未来也可能加入当前 Server；目前没有固定时间表。

## 发布 Tag 检查

发布 Tag 必须与根 `package.json` 和 `packages/plugin/package.json` 的版本一致，例如 `v0.4.15`。Tag 工作流会执行 workspace check、测试、构建、插件 npm 打包、Browser 扩展打包和 SHA256 校验；Server Docker 镜像也从同一个 Tag 构建。

本地可先运行：

```bash
pnpm --filter './packages/**' -r build
pnpm -r check
pnpm -r test
NODE_ENV=production pnpm --workspace-concurrency=1 -r build
node scripts/verify-dsh-plugin.mjs
pnpm --dir packages/plugin pack --pack-destination /tmp/dsh-release-assets
```
