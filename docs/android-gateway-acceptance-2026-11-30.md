# Android 普通及 Pro Gateway 真机验收

2026-11-30，haru Android 真机使用同一候选 APK 连接测试环境的真实 Host。APK SHA-256 为 `855dcb64e28ed1216dba78d82bc796aae34981ee18f16e4e39e834086fda750f`。登录和设备列表使用测试主站。

| 控制连接 | 同一局域网内的 WebRTC P2P | Gateway Relay |
| --- | --- | --- |
| test-dsh.r2049.cn | 手机读取到 Host 上新建的目录。选中的 UDP 地址对上捕获手机发出 7 个、收到 6 个 DTLS 应用数据包。 | 手机读取工作区，Gateway 记录 216,993 字节中继流量。 |
| test-pro.r2049.cn | 手机读取到另一个新建目录。选中的 UDP 地址对上捕获手机发出 11 个、收到 15 个 DTLS 应用数据包。 | 手机读取到隔离 Host 上的测试目录，Gateway 记录 41,424 字节中继流量。 |

两条 P2P 路径均使用私网 host 候选。跨公网 NAT 打洞未验证。Relay 结果来自同一 APK 的前一轮验收，当时 ICE 超时后连接回退到 Gateway Relay。TURN 数据通道未计入通过项。
