# 网络与传输

本文解释 DSH Remote 的网络拓扑、连接建立、LAN/P2P/TURN/Relay 选路与降级行为。线协议字段和状态机的规范性定义仍以 [Remote Protocol v1](protocol.md) 为准。

## 结论

Host 不监听公网端口，也不要求路由器端口转发。Host 与 Client 都主动连接 Remote Server；数据面优先尝试 WebRTC 直连，不能建立直连时自动使用 TURN 或 WebSocket Relay。

默认路径优先级是：

```text
LAN -> P2P -> TURN -> Relay
```

无论选择哪条路径，Harness 业务消息都先经过 Noise 端到端加密。网络层只搬运密文，不改变身份验证和业务权限边界。详细安全说明见[端到端加密](end-to-end-encryption.md)。

## 1. 网络拓扑

```text
                         HTTPS / WSS
                +----------------------------+
                |                            v
+---------+     |     +----------------------------------+
| Client  |-----+---->| Remote Server                    |
|         |           | account / presence / signaling  |
|         |<--------->| opaque WebSocket Relay           |
+----+----+           +------------------+---------------+
     |                                   ^
     | WebRTC DataChannel                | HTTPS / WSS
     | LAN / P2P / TURN                  |
     +------------------------------+----+
                                    |
                               +----+----+
                               |  Host   |
                               | Plugin  |
                               +---------+
```

Remote Server 负责账号授权、设备在线状态、连接协调、WebRTC signaling、短期 TURN credential 下发和 Relay 路由。本仓库另提供单账号最小 `apps/server`；完整多账号 Server、Remote Web 和 Admin 位于独立仓库。

### 按 Host 发现网关

Android、iOS 和 HarmonyOS 在本地没有有效线路缓存时向原 Server 查询 `GET /api/v1/routing/hosts/{id}`。普通和 Pro 线路均使用该 Server 下发的 API 与 WebSocket 地址。跨站只接受 HTTPS 和同主机、同端口的 WSS，路径固定为 `/ws/v1/connect`。普通线路可携带独立于域名的 `gatewayId`。只有旧版普通线路省略端点或旧 Server 不支持发现时才沿用配置地址。缓存按 Server、账号、Client 设备和目标 Host 隔离，成功建连后保存 5 分钟，命中不续期。收到 `1013 / rediscover gateway` 或网关建连失败后清除该记录，下次连接重新查询。自部署使用相同规则。

控制 WebSocket 和本次连接的 TURN 请求使用选中的网关。登录、设备身份和令牌刷新始终使用配置的 Server。缓存到期不打断现有会话。旧客户端可通过已配置跨网关转发的原入口连接共享 Host。

## 2. 三个网络平面

DSH Remote 把网络通信分为三个职责不同的平面。

### 2.1 REST 平面

Client 与 Host 通过 HTTPS 完成：

- 账号登录和设备注册；
- access/refresh token 轮换；
- Host 列表、设备详情与 presence 查询；
- 受 membership 保护的 identity key 查询；
- 按 `connectionId` 获取短期 ICE/TURN 配置。

Android 和 iOS 优先调用 `GET /api/v1/device-directory`。仅当旧 Server 明确返回 HTTP 404 且错误码为 `METHOD_NOT_FOUND` 或 `NOT_FOUND` 时，改用 `GET /api/v1/devices` 和逐台详情，详情缺少在线状态时再查 presence。目录不完整或授权信息不一致时保留原目录和信任记录。同一账号的并发自动刷新共享进行中的请求，成功后 3 秒内打开切换面板或收件箱复用结果。手动刷新跳过复用。切换账号或变更设备时清除复用状态。打开自动连接进度面板不会再次请求目录。

冷启动时，凭据与当前 Server、账号和 Client 匹配后，已在本机信任的目标可与目录请求并行建连。优先恢复范围匹配的会话，其次使用上次 Host，最后使用唯一可信 Host。此时不依据上次保存的在线状态，也不把本地记录发布为实时目录。深链接及无明确目标的启动仍等待目录。网关授权、Host 信任检查和 Noise 身份校验照常进行。目录确认撤销、密钥变化或云授权暂停会中止对应连接，目录超时或在线状态变化不会单独导致断线。

生产 Server 必须使用 HTTPS；只有 localhost 开发环境允许 HTTP。Token 放在认证 header 或请求体中，不能进入 URL、日志或 WebRTC signaling。

自建 Server 如果运行在企业内网的非标准地址段，可以通过 Host 配置 `httpServerAllowlist`
放行 HTTP。配置值支持 IPv4/IPv6 CIDR、单个 IP 和精确主机名，例如：

```json
{
  "serverUrl": "http://11.23.4.5:8080",
  "httpServerAllowlist": ["11.0.0.0/8"]
}
```

也可以设置环境变量 `DSH_REMOTE_HTTP_SERVER_ALLOWLIST=11.0.0.0/8,2001:db8::/32`。
该白名单只放宽 HTTP origin 检查，HTTPS 不受影响。文件中的显式配置优先于环境变量，
未知或无效的网段会拒绝启动。

### 2.2 Control 平面

Host 和 Client 各自建立一条出站 WebSocket：

```text
wss://<server>/ws/v1/connect
```

Control channel 使用可读 JSON frame 承载：

- `hello`、协议版本与 capability 协商；
- `connect.request` / `connect.incoming` / `connect.accepted`；
- WebRTC offer、answer 与 ICE candidate；
- `transport.selected`；
- opaque Noise handshake bytes；
- Relay assignment metadata and legacy Relay ciphertext；
- ping/pong 与连接级错误。

Control frame 不得包含 Harness 业务明文。Server 需要读取路由信息，但只能把 Noise handshake 与 transport ciphertext 当作不透明字节转发。

### 2.3 数据平面

连接建立时，双方通过 capability 与偏好选择数据路径：

- WebRTC 成功时，Noise ciphertext 直接作为 ordered DataChannel binary message 发送；
- WebRTC 不可用或失败时，具备 `transport.relay.attach` 的双方使用 Server 分配的 Relay
  data WebSocket，先发送 `relay.attach`，再通过该 socket 转发 Noise ciphertext；旧客户端
  继续经 Control WebSocket 的 `relay` frame 转发。

上层只依赖统一的 `RemoteTransport`，不会因为路径不同而改写 Harness RPC 或降低加密级别。

## 3. 连接建立与选路

一次连接按以下顺序建立：

1. Host 与 Client 向 Server 建立经过 device credential 认证的出站 WSS。
2. 双方在 `hello` / `hello.ack` 中协商协议版本、frame limits 与 `transport.*` capability。
3. Client 请求目标 Host，Server 校验同账号 membership、设备状态和 Host presence。
4. Server 创建 `connectionId`，通知 Host；若双方支持 `transport.relay.attach`，同时分配
   `relayEndpoint`、短期 `relayTicket`、`relayNodeId` 和 `relayEpoch`。
5. 如果双方和当前运行环境支持 WebRTC，Client 发起 offer/answer/ICE 协商；否则直接选择 Relay。
6. Initiator 确认 DataChannel 可用后发送 `transport.selected`。Host 在同一 connection 上确认一致的路径。
7. 双方通过 Control channel 交换 Noise IK handshake；完成后才开始业务通信。Relay data
   socket 只承载 opaque `relay` frame 和心跳，不能承载明文或永久凭据。

`transport.selected` 与 Noise handshake 的顺序是安全状态的一部分。Host 不会仅根据本地异步 RTC 回调猜测路径；乱序到达时会暂存握手，待数据面选择明确后继续。安全通道建立后，迟到或冲突的选路消息不能改写现有连接。

## 4. 四种连接模式

| 模式 | 承载 | 典型场景 | Server 是否转发业务密文 |
| --- | --- | --- | --- |
| `LAN` | WebRTC DataChannel | 两端位于可直达的本地网络 | 否 |
| `P2P` | WebRTC DataChannel | 公网、NAT 穿透或 overlay 网络直连 | 否 |
| `TURN` | WebRTC DataChannel 经 TURN relay | 无法直接打洞，但允许 TURN | TURN 转发 Noise ciphertext |
| `Relay` | 独立 WSS data WebSocket 的 `relay` frame；旧客户端使用 Control channel | WebRTC 不可用、协商失败或网络受限 | Relay node 转发 Noise ciphertext |

### LAN

LAN 不是另一套业务协议，而是 WebRTC 最终选中的 candidate pair 被识别为物理本地路径。RFC 1918、链路本地、回环地址和 mDNS/prflx 组合会参与判断。Tailscale 等 overlay/CGNAT 地址即使表现为 host candidate，也按 P2P 记录，避免把虚拟广域网络误标为物理 LAN。

当选中的是私网 `host` 和隐藏地址的 `prflx` 时，Tailscale 子网路由与普通局域网可能呈现相同的统计信息。若隐藏地址的一端还提供了 CGNAT 或 Tailscale IPv6 的 `host` 候选，按 P2P 记录。若双方选中的地址都明确是本地地址，仍按 LAN 记录。

对于选中的全局 IPv6 直连，Linux Host 可以用无下一跳网关的内核路由及对应网卡的 IPv6 邻居记录确认同链路，并通过加密连接向客户端报告。原生 WebRTC 隐藏已选候选对的对端地址时，支持探测的客户端会报告当前 IPv6 端点，供 Host 核对候选对端口、路由和邻居记录。验证通过后连接详情显示 LAN。经网关的全局 IPv6 仍显示 P2P。

### P2P

P2P 使用 ICE/STUN 尝试让 Client 与 Host 直接交换 DataChannel 流量。它通常延迟更低，也减少 Server 带宽，但能否成功取决于 NAT 类型、防火墙、IPv4/IPv6、企业网络策略和运行时 WebRTC 支持。Server 未下发 STUN（凭据获取失败、返回空列表或仅 TURN）时，插件会显式记录 WARN；此时预期语义是仅收集 Host 候选（有 TURN 时另加 relay 候选），插件层不会注入写死的公网 STUN 地址。

使用 werift 时，已识别的 Tailscale 网卡可提供 `100.64.0.0/10` IPv4 候选。macOS 的 `utun` 网卡通过同一接口上的 Tailscale IPv6 前缀识别。选中这条路径时显示为 P2P。

Host 使用 werift 时，会自动收集并发布通过网卡过滤的全局单播 IPv6 Host 候选，尝试公网 IPv6 直连。直连不可用时，仍可按配置回退到 TURN 或 Relay。

### TURN

当直接 candidate pair 无法连通时，WebRTC 可以使用 Server 下发的短期 TURN credential。TURN 只转发 WebRTC 数据包；其上仍有 DataChannel 的 DTLS 和 DSH Remote 的 Noise E2EE。TURN 服务无法读取 Harness 业务明文。

### Relay

Relay 通过分配的 WSS data endpoint 转发 Base64URL 编码的 Noise ciphertext。双方先使用绑定
`nodeId`、`connectionId`、设备和 `epoch` 的短期 ticket 发送 `relay.attach`，收到 `relay.ready`
后才发送业务帧。Relay node 不需要数据库或主服务密钥；它不要求 UDP 或端到端可达性，通常对
企业代理和严格 NAT 更稳健。旧客户端没有 attach 能力时，Server 保留 Control WebSocket
兼容路径。Relay node 和 Server 均禁止解密、解析、持久化或记录 Relay ciphertext。

## 5. 自适应尝试与降级

默认 Client 会按能力和运行环境尝试：

1. LAN/P2P direct path；
2. TURN path；
3. WebSocket Relay。

无法加载 WebRTC runtime、Server 禁用 WebRTC、ICE/TURN 配置获取失败、DataChannel 超时或协商失败时，连接建立流程会清理临时 RTC 状态并回落 Relay。用户选择 Relay-only，或 Host 配置 `forceRelay` 时，双方不尝试 WebRTC。

这套自动降级主要覆盖**连接建立阶段**。已建立连接在 Wi-Fi/移动网络切换、休眠唤醒或 DataChannel 关闭后的无缝迁移仍在完善；当前安全行为是关闭受影响的 Remote connection，再新建 transport 与 Noise channel，而不是在结果未知时把同一个 mutation 静默重发到另一条路径。

### Host 并行获取 ICE 配置

首次连接按普通流程选路。最近 30 分钟内成功完成认证的 LAN 连接可为同一 Server、双端设备身份及成员关系提供一次快连提示。桌面 Client 只在当前实例内保留最多 64 条。移动端按账号隔离，在安全存储中仅保存时间戳，自动模式确认 Wi-Fi 或以太网时才使用。时钟回拨或提示过期时忽略提示。

快连仍经过 Server 授权、Host 本地信任校验和 Noise IK。三方都支持且网关明确选中后，两端跳过 ICE 配置请求，直接用本地候选协商。探测期间不并行发起 TURN。诊断中的 `fastLan` 为 `hit` 表示命中，为 `miss` 表示重新按普通流程连接，缺省表示未启用。未命中后即使回退连上 LAN，也要等下一次普通 LAN 成功才恢复提示。800 ms 仅限制探测阶段，回退还需重新鉴权与选路。

Host 与网关协商 `transport.ice.prefetch.v1` 后，Host 在发送 `connect.accepted` 后立即为当前 WebRTC 连接请求 ICE 配置，与 Client 的请求并行。收到 Offer 时复用这一请求。仅当预取返回 `404 CONNECTION_NOT_FOUND`，且 Offer 已到达同一条仍在协商的连接时，重新按原流程读取一次。旧网关继续在 Offer 到达后获取配置。仅 Relay 的连接不预取。关闭或改走 Relay 时取消未完成的请求。

Client 诊断中的 `controlReadyMs`、`acceptedMs`、`rtcReadyMs` 分别记录从当前控制连接开始到 hello.ack、connect.accepted 和 DataChannel 就绪的累计毫秒数。`clientIceMs` 和 Host 侧的 `hostIceMs` 是各自获取配置的耗时，可能重叠。`noiseReadyMs` 从发送第一步握手计至校验完成。`totalMs` 从客户端开始拨号计至安全通道就绪，包含拨号准备和选路。未执行的阶段省略。

### Node WebRTC 运行时回退

默认配置下，Host 在独立 Node 子进程中运行原生 WebRTC。子进程异常崩溃后，当前连接失败，同一插件实例的后续连接使用 werift，包括已缓存的连接工厂。正常关闭不会触发切换。若仅原生 DataChannel 发送抛错，Host 关闭受影响的连接，不重发数据，也不禁用原生后端。

macOS 上，即使 Node 版本相同，应用签名和动态库加载权限也可能不同。插件优先探测 `DSH_REMOTE_NODE`，随后尝试当前运行时、DSH 自带 Node、PATH 和常见安装位置，包括 nvm、Homebrew 的 `node@…` 和 fnm。只有实际能加载 `@roamhq/wrtc` 的独立 Node 才会用于原生 WebRTC。

自动回退时，日志会出现 `native WebRTC helper unavailable; falling back to werift`。若原因为 `addon-load-failed`，可将 `DSH_REMOTE_NODE` 设为能加载该模块的独立 Node 可执行文件绝对路径，确保启动 Desktop 的进程继承该变量，然后完全退出并重新启动。若为 `missing-package`，请检查插件安装是否包含可选依赖 `@roamhq/wrtc`。回退到 werift 后仍会尝试直连。

非 glibc Linux 默认使用 werift。可设置 `DSH_REMOTE_WEBRTC_BACKEND=werift` 强制使用它。显式选择 `native-inprocess` 时，进程内原生后端不具备子进程崩溃隔离能力。

## 6. 防火墙、NAT 与代理

### 最低网络要求

如果设备能通过 HTTPS/WSS 访问 Remote Server，Relay 路径即可工作；Host 无需接受任何公网入站连接，也不需要在路由器上配置端口转发。

### 获得更好的直连概率

允许 WebRTC/ICE 使用 UDP，并允许访问 Server 返回的 STUN/TURN 地址，可以提高 LAN、P2P 或 TURN 成功率。具体端口由部署侧 ICE 配置决定，本仓库不写死公网 TURN 地址或端口。

### 严格企业网络

Node Host 的控制连接和 Relay 数据连接按目标协议读取 `HTTP_PROXY`（WS）或 `HTTPS_PROXY`（WSS），支持小写变量和 `NO_PROXY` 例外。

只允许 HTTP 代理、TLS inspection 或限制 UDP 的网络可能使 WebRTC 失败。此时客户端应降级到 WSS Relay；代理、证书和系统休眠/唤醒行为仍需要按各平台做真实环境验证。

## 7. 帧、顺序与大消息

- WebRTC DataChannel 名称为 `dsh`，使用 `ordered: true`。
- Relay frame 携带 `connectionId`、目标设备、递增诊断 counter 与 Noise ciphertext。
- Noise transport 单消息上限为 65,535 bytes；超过 48 KiB 的业务消息先在 secure channel 层分片，完整消息上限为 4 MiB。
- WebRTC 层还会对较大的 Noise ciphertext 做透明 chunking，以适配不同 DataChannel 实现的发送限制；重组发生在 Noise 之下，不改变加密语义。
- 图片 Prompt、attachment response 与工作区二进制下载（见[下载协议](protocol.md#workspacedownloadbinaryv1)）还有各自的有界业务分块和并发限制。

任何未知 connection、错误 target、非法顺序、重复分片或超限消息都必须 fail closed，不能因为网络重试而放宽身份或消息校验。

## 8. 断线与恢复

Host 的 Control WebSocket 从 `initialDelayMs` 开始指数退避，每次在当次窗口的 50%–100% 内随机等待，窗口不超过 `maxDelayMs`（默认依次 2–4、4–8、8–16、15–30 秒）；连续在线 5 秒才重置 Host 的退避计数；WebRTC/Relay 控制恢复循环为 0–15 秒。单条逻辑 connection 断开时，Host 只清理对应的 Noise/RTC、pending RPC 与 stream，不影响其他已连接 Client。

业务连接断开后：

1. 未完成 tunnel RPC 失败；
2. 原生 mux/host 或 Typert Remote stream 关闭；
3. Desktop Remote 保留所选 Host 的 authority，离线请求失败，不回落 Local；
4. 再次连接时重新完成 membership/trust 校验、选路和 Noise 握手；
5. 由官方 Harness UI 重开 stream 并重新读取 history baseline。

Desktop Harness Remote 使用现有 `reconnect` 配置自动重建断开的连接：从 `initialDelayMs` 开始指数扩大窗口至 `maxDelayMs`，每次在窗口的 50%–100% 内随机等待，每次重新校验 membership、固定的 Host key、选路和 Noise 握手。恢复后通知官方 Connection 重开原生订阅，不刷新页面或重发 Prompt、审批、终端输入。退出 Remote、注销、切换 Host 或停止插件会取消等待和在途连接；身份/权限异常、加密校验失败及 `CONNECTION_REPLACED`（WebSocket 4003）停止自动恢复。`reconnect: false` 同时禁用此自动恢复。

移动端保留已选设备和会话，按当前代次恢复。手动断开、切换设备、需要重新认证或明确拒绝重试都会阻止旧连接自动恢复。

- Android 仅对已连接过的设备复用前台服务、Headless JS 和唤醒锁，从进入后台恢复起，在第 5–20、75–105、185–215 秒各随机安排一次尝试。明确断网时暂停拨号，复网后可在 1–10 秒内提前使用前两次中的下一次，最后一次留给较晚上线的 Host。后台连续连接满 30 秒后再次断开，才开启新一轮预算。短暂上线不重置次数或延长截止时间。240 秒后不再发起后台尝试，已发起的请求按各自超时结束。预算耗尽后释放服务。
- iOS 挂起期间不依赖定时器重连。两端回前台时恢复前台策略，若挂起前已断网则刷新网络状态，已有连接用加密请求复核。若拨号定时器迟到至少 10 秒，重新随机等待 1–10 秒，仍受原截止时间限制。
- 自动模式下，前台确认 WebRTC 数据通道断开后，首次重连可立即使用 Relay。后续重试和手动连接按当前网络重新选路。已连接过的设备在前台遇到网关或 Host 离线时，首次等待 1–5 秒，后续窗口上限依次为 8、12、16、30、45、60、60 秒，在上限的 50%–100% 内随机等待；持续故障最终转为原有低频探测。明确断网后恢复网络仍等待 0.5–1.5 秒，明确 Host 离线时保留其当前阶梯，不重置预算。首次连接的重试与后台预算不变。前台连续连接满 5 秒后重置普通退避，更短的连接至多保留一级退避。在线切网可以提前普通重试，不能推迟已排定的重试。
- Android 和 iOS 仅在拨号时选路。自动模式下，Wi-Fi 优先 LAN、P2P、TURN、Relay，蜂窝网络跳过 LAN。Android 自动拨号确认使用 Wi-Fi 或以太网时，向原生 WebRTC 传入 `candidateNetworkPolicy: low_cost`，限制同时在线的高成本蜂窝候选。此策略不保证目标在同一局域网，仍由 ICE 检查可达性。快速回退到 Relay 后，连接健康就继续使用，拨号失败则恢复完整选路。周期健康检查、回到前台或切换网络均不会主动升级已建立的通道。用户手动更改连接方式会重新拨号。
- 打开会话时遇到可恢复的读取超时，先用只读加密请求检查连接。连接健康时只重试一次会话读取，连续两次探测失败才尝试重连。切换会话或设备后，旧检查结果失效。
- 全局事件、控制订阅或当前会话跟随意外结束或遇到临时错误时，先用只读加密请求检查通道，健康时只重建中断的订阅。每类订阅在 60 秒内最多重建两次。达到上限或探测失败时交给连接恢复流程。身份、权限、协议错误和明确拒绝重试的错误会停止恢复。旧事件订阅的审批和问题不能在新订阅上代答。
- 加密通道恢复后，若所选会话的历史或订阅读取遇到临时故障，沿用当前连接，分别等待 3–8 秒、15–30 秒，最多再试两次。若重试到期时应用忙碌或正在重连，则等该操作结束再核对当前会话。新的会话加载、连接换代、设备或会话切换会使旧任务失效。最近连接设备偏好写入失败时保留当前连接。

移动端在收到网关重发现指令或传输握手失败后清除该设备的旧线路，删除失败时在当前进程绕过旧缓存。代理返回非 JSON 的 HTTP 5xx 按临时故障交给连接恢复策略，HTTP 层不自动重发操作。验收时分别记录网关 hello、加密通道可用和原会话历史或订阅恢复；仅有 hello 无法证明业务已恢复。

当前项目不维护另一套业务 event replay buffer，也不会自动重放结果未知的 Harness mutation。桌面端 CodeX/ACP 的独立虚拟工作区仍需手动重新打开，不会在掉线后自动切换到 Harness。完整的网络切换 UI、心跳/RTT，以及真机上的恢复体验仍需验证。

### 断开来源与 `CONNECTION_FAILED`

`CONNECTION_FAILED` 有两个来源：

- Server 下发的 `error` 控制帧，携带 `connectionId` 与 `retryable`；
- Host 在本地 DataChannel、握手或 secure channel 失败时使用的兜底 code。

两者都会关闭同一条逻辑 connection。排查时应先看日志来源，不要只凭 code 判断：

- `server closed a remote connection` 表示 Server 主动关闭该 tunnel。`retryable: true` 使用
  info 级别，因为它也覆盖普通 Client 断开；不可重试的关闭使用 warn。
- `peer connection disconnected` 的 `closedBy` 为 `server` 或 `host`，并保留 `code` 与
  `retryable`。
- `relay data connection failed; disconnecting peer` 表示当前独立 Relay data socket 触发拆链，
  `reasonCode` 区分 socket 关闭、收到 detach、非法帧及帧处理失败；socket 关闭另记录
  `closeCode` 与归类后的原因。该日志只描述触发点，不代表已确定断线根因，不记录原始帧或关闭文本。

Retryable 关闭后由 Client 重新执行完整选路与 Noise 握手。Host 不会把已认证的活动通道原地
迁移到另一条路径，也不会重放关闭前的 mutation。

## 9. 网络可观察性与隐私

Client 可以把当前模式显示为 `LAN`、`P2P`、`TURN`、`Relay` 或 `Disconnected`，并统计连接期间发送/接收的密文字节。WebRTC 诊断可包含 ICE、candidate pair 与 fallback 原因，用于定位网络问题。

这些诊断不得包含 token、私钥、Noise secret、Prompt、源码、工具输出或解密后的业务 payload。IP、candidate、连接时间和字节数本身仍属于敏感网络元数据，导出或上传日志前应脱敏。

Android 和 iOS 的连接日志保留当前进程最近 500 条事件。排查恢复失败时，先看 `app-state` 与 `recovery` 的计划等待时间和定时器迟到时间，再看 `route` 的选路原因、实际网关 `gatewayHost` 和是否命中网关缓存 `gatewayCached`。`connect` 开始事件关联本次连接代次 `generation` 与拨号编号 `attempt`。这两个数字只在当前进程内有效，重试和健康检查事件中的 `attempt` 则是各自的尝试次数。

冷启动的 `startup` 事件以应用导航器首次挂载为起点。`bootstrapMs` 包含本地设置和启动目录刷新，`autoConnectWaitMs` 记录进入自动连接界面的累计耗时，`startupToReadyMs` 记录连接就绪的累计耗时，不含原生启动和之后的历史消息加载。`devices` 中的 `credentialLoadMs` 包含等待凭据锁的时间，`directoryMs` 包含认证、目录请求和本地核对。`route` 中的 `gatewayResolveMs` 包含认证及网关缓存读取，`hostDescribeMs` 记录 Host 描述查询耗时。各项可能重叠，不能直接相加。

独立 Relay 的 `handshake` 事件中，`relaySocketOpenMs` 记录创建 WebSocket 到打开的时间，`relayAttachMs` 记录从开始发送绑定请求到校验通过的时间。连接未完成时可结合 `relay-path` 判断停在哪一步。

选中 Relay 后，`relay-path` 记录转发方式 `relayPath` 和端点 `relayHost`。独立节点（`node`）开始接入时记录 `starting`，校验 `relay.ready` 成功并完成传输选择后记录 `ready`。控制通道转发（`control`）直接记录 `ready`，端点与网关相同。LAN、P2P 或 TURN 成功时不会记录备用 Relay。传输就绪后，还要看 `connect` 和 `route` 是否就绪。

网关和 Relay 端点只显示域名与显式端口，IP 和常见内网名称使用进程内别名。同一域名下的不同节点可通过 `relayNodeRef` 区分。别名和节点编号仅供当前进程内比对，达到数量上限后不再分配。日志不含原始节点 ID、URL 路径、查询参数或接入票据。

`connect-stage` 的 `stageMs` 表示刚结束的阶段耗时，`to` 表示下一阶段。如果正在恢复已选会话，还要检查 `session-restore`。`stream-failed` 和 `stream-ended` 区分全局事件、控制订阅和当前会话跟随。错误码只保留白名单值。耗时不足一秒的成功设备 GET 不逐条记录，设备目录刷新统一查看 `devices` 汇总。

## 10. 当前实现状态

已实现的基础能力：

- Protocol v1 Control/Relay 与 capability 协商；
- WebRTC offer/answer/ICE、STUN/TURN 短期 credential 接入；
- LAN/P2P/TURN 路径识别、DataChannel chunking 与 Relay fallback；
- Desktop Plugin 与 Android Client 的 Adaptive transport 接入；
- 所有路径上的 Noise E2EE 与按 connection 隔离。

当前路径、后端与平台的已知限制统一维护在 [TODO](TODO.md)。已有 P2P/TURN 互操作不保证所有 NAT、代理、休眠和移动网络条件均可用。

### 独立 LAN 下载数据通道

Android 在 LAN 模式下可通过已选 Host 的 RFC1918 IPv4 地址，用独立 Noise/TCP WebSocket
下载至少 1 MiB 的原文件。双方须支持 `workspace.download.lan.v1`，手机须支持原生二进制
WebSocket 发送。打开文件、领取一次性票据和关闭下载仍走原认证连接，仅下载分块走新通道。
IPv6、P2P、TURN、Relay、小文件和旧版本沿用原传输。见[下载协议](protocol.md#可选-lan-tcp-下载扩展)。

### 独立 LAN 上传数据通道

具备 `workspace.upload.lan.v1` 时，Android 可为至少 1 MiB 的二进制文件临时打开独立 Noise/TCP WebSocket。入口只绑定实际 LAN 网卡的 RFC1918 IPv4，票据经原认证通道协商，并绑定原连接、设备、会话和上传。小文件、P2P、TURN/Relay、IPv6 或旧客户端继续使用原上传通道。

这不改变聊天或 Control 路径；原连接失效时入口与未提交文件销毁。文件 open 发出后不能换通道重放，详见[上传协议](protocol.md#workspace-upload)。

### 可选控制租约恢复

Server、Host、Client 都声明相应能力且双端确认授权租约后，健康 WebRTC 或独立 Relay 数据连接可在有限时间内跨越 Control 中断。租约不延长到端点/数据 socket 重启，不授权新连接，不重放业务，也不重置 Noise counter。最小自部署 Server 不声明此扩展；未协商或数据面失效时仍按完整重连处理。

详见统一的[控制面恢复设计](design/control-recovery.md)。

## 11. 实现与规范入口

- 统一传输接口：`packages/webrtc/src/transport.ts`
- Client 自适应选路：`packages/webrtc/src/adaptive-transport.ts`
- 通用 WebRTC DataChannel、分片和选路诊断：[ds-harness-remote-p2p](../packages/p2p/README.md)。独立应用可用 `dsHarnessRemote.connect({ pairKey })` 自动匹配并验证双方持有同一密钥。默认信令地址为 `wss://share.r2049.cn/ws/v1/p2p`，显式指定 `host` 时仅使用该服务。双方的随机数、角色、会话标识及完整的 SDP offer 和 answer 一起参与 HMAC-SHA256 校验。底层 `RtcDataChannelTransport` 仍支持应用自行接入信令和认证。
- DSH 适配层：`packages/webrtc/src/rtc.ts` 保留 `dsh` 通道名和原有 RTCH 分片格式，DSH 两端仍经 Noise 认证和加密。
- Host signaling 与连接管理：`packages/plugin/src/server-connection.ts`
- Client 连接编排：`packages/plugin/src/client-runtime.ts`
- 规范性协议：[Remote Protocol v1 §10–14](protocol.md#10-control-channel)
- 尚未完成的验证：[TODO](TODO.md)
