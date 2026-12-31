# 自部署独立 Relay

保留 `https://dsh.r2049.cn` 的账号、配对、授权和连接协调。只在 Host 和自己的节点上配置密钥，Client 沿用现有独立 Relay 协议。节点不加入公共池，只服务配置它的 Host。LAN、P2P、TURN 的优先级不变。

需要公共网关与 Host 同时支持 `transport.relay.private.v1`，Client 支持 `transport.relay.attach`。旧网关和本仓库的最小 `apps/server` 沿用原选路。

## 部署

在节点上用 `openssl rand -hex 32` 生成随机密钥，安全保存并通过环境变量 `DSH_RELAY_SECRET` 注入两边。每个节点使用独立密钥。不要提交密钥、放入 URL 或记录请求头和请求体。

在本目录执行以下命令，或使用 Node.js 22 及以上版本执行 `npm ci && npm start`。

```sh
docker build -t dsh-relay .
docker run -d --restart unless-stopped --name dsh-relay \
  -e DSH_RELAY_SECRET -p 8787:8787 dsh-relay
```

放行一个 TCP 端口即可。Docker 可用 `-p 9000:8787` 更换外部端口，直接运行 Node 时可设置 `DSH_RELAY_PORT=9000`。

## 在 Remote Host 设置节点

打开 Remote 设置，在「远程控制、工具与提醒」下方展开 **网络与连接**，选择 **自用中继服务器**。填入双方可达的公网 IPv4 和端口，并输入与节点相同的密钥（32–128 位英文字母、数字、下划线或短横线）。点击 **保存** 后，新连接需要中继时优先使用自用中继服务器，不可用时自动回退到默认线路。当前连接不受影响。「测试连接」仅验证 Host 到节点的连通性与密钥，不修改配置。已保存的地址可留空密钥测试。实际走自用中继服务器的连接数单独显示。修改配置须重新输入密钥。

密钥以本机私有文件保存，按 Server 和 Host 身份隔离。设置页只回显节点地址。选择 **默认线路** 并点击 **恢复默认线路** 会删除保存的密钥，并停用该 Host 的环境变量配置。重置身份后本机设置会清除。

无人值守部署也可以使用以下 Host 进程环境变量。环境变量作为未在设置页操作时的默认值，修改后需重启 Host。

```dotenv
DSH_RELAY_ENDPOINT=<公网IPv4>:8787
DSH_RELAY_SECRET=<替换为同一份随机密钥>
```

Host 自动补齐 `ws://` 和 `/ws`。公共网关只接收本次连接的地址、epoch 和 Client 票据，不接触长期密钥或 Host 的私有节点票据。网关限制为公网 IPv4 字面地址和固定路径，防止 Host 引导 Client 访问本机或内网。

- Host 经同一端口访问 `POST /reserve`，两端通过 `/ws` 传输。请求和响应均有签名。Host 和节点时钟偏差应小于 45 秒。
- WS 下业务由 Noise 加密，但网络观察者能看到设备标识和一次性票据，主动拦截可能干扰绑定。限制明文流量的系统可能阻止 WS。Web 仅使用 WSS，否则沿用官方节点。可在外部终止 TLS 并设置 `wss://<公网IPv4>:端口/ws`，证书须对该 IP 有效。

## 连接和故障

- Host 校验设备身份后预留节点，最多等待 1.5 秒。预留失败、未配置、Agent Share 或能力不匹配时保留原分配。
- 节点在内存中保存连接 ID、设备对、节点标识、epoch 和套接字状态。每端票据限用一次，有效期 45 秒。最多同时保留 512 个连接，包括未完成的预留。
- 票据发出后单端不可达，需要重新建连。Host 清理尚未完成 Relay 握手的连接后，会为该 Client 暂停分配 60 秒。掉线后重新执行 Noise 握手，不恢复旧套接字，不重放业务请求。
- 本目录运行 `npm test` 验证节点绑定与重放保护。在仓库根目录运行 `pnpm --dir packages/plugin exec vitest run tests/server-connection.test.ts` 验证 Host 分配与回退。
