# 自部署独立 Relay

适用于本仓库的单账号 `apps/server`。只需配置 Server 和一个节点。Host、Client 继续连接原 Server，双方支持 `transport.relay.attach` 时自动获取各自的短期票据。LAN、P2P、TURN 选路不变。只有选中 Relay 才使用节点的 WebSocket 转发 Noise 密文。

## 部署

在节点上用 `openssl rand -hex 32` 生成随机密钥，安全保存并通过环境变量 `DSH_RELAY_SECRET` 注入两边。每个节点使用独立密钥。不要提交密钥、放入 URL 或记录请求头和请求体。

在本目录执行以下命令，或使用 Node.js 22 及以上版本执行 `npm ci && npm start`。

```sh
docker build -t dsh-relay .
docker run -d --restart unless-stopped --name dsh-relay \
  -e DSH_RELAY_SECRET -p 8787:8787 dsh-relay
```

放行一个 TCP 端口即可。Docker 可用 `-p 9000:8787` 更换外部端口，直接运行 Node 时可设置 `DSH_RELAY_PORT=9000`。在 `apps/server/.env` 填入三端都能访问的 IP 和外部端口，密钥与节点一致。

```dotenv
DSH_RELAY_ENDPOINT=192.0.2.10:8787
DSH_RELAY_SECRET=<替换为同一份随机密钥>
```

在 `apps/server` 下运行 `docker compose up -d --build`。Server 自动补齐 `ws://` 和 `/ws`。使用官方托管 Server 时，仅部署此节点不会生效。

- Server 经同一端口访问 `POST /reserve`，Host 和 Client 访问 `/ws`。预留请求与响应均有签名，长期密钥不会在网络上传输。请保持两台服务器时间同步，允许偏差 45 秒。
- WS 下业务仍由 Noise 加密，但网络上的观察者能看到设备标识和一次性票据，主动拦截可能干扰绑定。公网建议在外部终止 TLS，设置 `DSH_RELAY_ENDPOINT=wss://relay.example.com/ws`。HTTPS 网页和限制明文流量的移动系统可能阻止 WS。节点本身无需配置域名或证书。

## 连接和故障

- Server 预留连接最多等待 1.5 秒。预留失败、未配置或任一端不支持时沿用内置中继。关闭功能时清空两个环境变量并重启 Server。
- 节点仅在内存中保存连接 ID、设备对、节点标识、epoch 和套接字状态。每个票据限对应设备使用一次，有效期 45 秒。节点最多同时保留 512 个连接，包括未完成的预留。
- 票据发出后单端不可达，需要重新建连。Server 在等待绑定或握手时收到连接失败，会为该设备对暂停分配 60 秒。会话中断后重新执行 Noise 握手，不恢复旧套接字，不重放业务请求。
- 本目录运行 `npm test` 验证绑定和重放保护。在仓库根目录运行 `pnpm --dir apps/server test` 验证分配、密文收发及回退。
