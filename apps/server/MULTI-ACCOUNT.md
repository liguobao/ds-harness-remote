# 多账号隔离（本 fork 的分叉功能）

> **与上游的有意分叉**：上游 `liguobao/ds-harness-remote` 的 `apps/server` 是单账号最小自部署 Server，仓库 `AGENTS.md` 明确把“多账号 Server”列为禁止实现。本 fork（`zssshk/ds-harness-remote`）按仓库所有者的决定实现了多账号隔离，不再与上游该条规则保持一致。合上游更新时 `apps/server/src/{store,server,gateway}.ts`、`apps/server/tests/` 与本文档存在冲突，需要人工处理。

## 方案

方案 A：各账号完全隔离。每个账号只能看到自己的主机和设备，互相看不到；同一台 DSH 主机上的会话仍是共用的——隔离的单位是“账号能看到哪些主机/设备”，不是 DSH 会话本身。

## 数据结构（`data/state.json`，version 2）

- `accounts`：邮箱 → `{ salt, verifier, isAdmin, createdAt }`。密码只存 scrypt 校验值（每账号独立 salt，`scryptSync(password, salt, 32)`），绝不存明文。
- 每个设备加 `account` 字段，每个 token 加 `account` 字段。
- Web 登录会话（内存）绑定到账号：`{ account, isAdmin, expires }`。

## 迁移（v1 → v2，首次启动自动完成）

- v1 的账号沿用其 salt 与 verifier 原样成为首个管理员账号（`isAdmin: true`），**不需要知道原密码、不用改密码**。
- 全部已有设备和 token 归属该账号，**不撤销、不清 token**，已注册的主机无需重注册，手机 App 不断连。
- 之后环境变量 `DSH_SERVER_ACCOUNT` / `DSH_SERVER_PASSWORD` 只作首次启动引导：accounts 已存在时改环境变量不会覆盖已存密码、不会丢设备或 token。改密码走下面的接口。

## 管理接口（须管理员会话）

以下示例用占位值，`$TOKEN` 为管理员登录返回的 token。

```bash
# 登录（返回 token、isAdmin）
curl -X POST https://dsh.allclb.com/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"<管理员密码>"}'

# 列出账号（只返回 email / isAdmin / createdAt / deviceCount，绝无 salt 与 verifier）
curl https://dsh.allclb.com/api/v1/admin/accounts \
  -H "Authorization: Bearer $TOKEN"

# 建账号（密码至少 12 位；isAdmin 省略为 false）
curl -X POST https://dsh.allclb.com/api/v1/admin/accounts \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"email":"guest@example.com","password":"<新账号密码>","isAdmin":false}'

# 管理员重置某账号密码（会结束该账号的全部 Web 会话；设备 token 不受影响）
curl -X POST https://dsh.allclb.com/api/v1/admin/accounts/guest%40example.com/password \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"password":"<新密码>"}'

# 删账号（删不掉自己、删不掉不存在的账号；删除会撤销该账号的全部设备与 token）
curl -X DELETE https://dsh.allclb.com/api/v1/admin/accounts/guest%40example.com \
  -H "Authorization: Bearer $TOKEN"
```

账号自己改密码（须验旧密码，改完当前 Web 会话失效，需重登录）：

```bash
curl -X POST https://dsh.allclb.com/api/v1/auth/password \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"currentPassword":"<旧密码>","newPassword":"<新密码>"}'
```

## 隔离规则

- 设备列表、单个设备查询、改名、删除、`/api/v1/devices`、presence、TURN 凭据全部按账号过滤。
- 跨账号访问一律按“设备不存在”（`DEVICE_NOT_FOUND` 404）处理，不返回无权，以防泄露对方设备存在。
- 网关 `connect.request`：对方账号的主机按 `HOST_OFFLINE` 处理，不下发 `connect.incoming`。
- 删账号会撤销其设备与 token；改 Web 密码不影响设备 bearer token（两者已解耦）。

## 部署注意事项

- 部署前备份数据卷（`dsh-relay-data`）、`/root/dsh-relay/.env` 与 `compose.yaml`；出问题用备份回滚到上游镜像即可。
- 换镜像后首次启动自动迁移 v1 state，旧账号无需重注册；先确认旧账号能登录、主机重连在线，再通知用户在手机 App 里确认。
- 新账号的邮箱和密码由管理员在需要时创建，不要写进仓库、聊天记录或记忆文件。

## 验证

`apps/server/tests/multi-account.test.ts`（合成数据，临时目录）：

- v1 合成 state 迁移后旧密码仍能登录、设备与 token 保留、文件已是 version 2；
- A/B 账号 REST 隔离（列表、单个查询、改名、删除均为不存在）；
- B 的 client 连不到 A 的 host（`HOST_OFFLINE`），同账号可连；
- 管理员建删账号、改密码、自改密码、错误密码登录失败；
- accounts 已存在时换环境变量密码不丢数据（另见 `refresh-recovery.test.ts` 与 `server.test.ts` 的对应用例）。
