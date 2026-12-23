# HarmonyOS 客户端

源码位于 [`apps/harmony/`](../apps/harmony/)，面向 HarmonyOS 7.0（API 26）及以上设备，使用 ArkTS / ArkUI。WebRTC 数据通道由本地 ArkWeb 页面承载；身份、Noise 握手和 RPC 在 ArkTS 层处理。

## 功能与边界

客户端提供账号登录、Host 选择、多会话、历史与流式回复、模型和权限选择、图片与语音输入，以及 LAN/P2P/TURN/Relay 连接。设置里的「连接方式」可在自动（LAN/P2P 优先，认证后带内升级）、TURN 优先与仅服务器中继之间切换；已连接时切换会立即重连，选择会持久化。具体可用功能取决于 Host 暴露的能力。

连接默认优先尝试 WebRTC（LAN/P2P/TURN），失败后回落中继并完成 Noise 认证；Host 通告 `remote.transport.upgrade.v1` 时，尚在中继上的客户端再经已认证 RPC 在带内升级到 TURN/P2P/LAN 直连（见 [协议 §带内传输升级](protocol.md)）。升级失败保持中继数据面，不阻断会话；切换不重建 Noise 密钥、不重置流订阅。初始目录/历史读取与升级协商有界并行：Wi-Fi/有线最多等待 450 ms、蜂窝最多 250 ms 后回落中继。

本客户端是独立实现，不代表与 Android、Codex 或 ACP 客户端完全等价。它不在手机上运行 Host，不改写 Host 的会话存储。协议以 [protocol.md](protocol.md)、共享包及 `packages/protocol/fixtures/` 为准。

Host 若在 Noise 身份校验之外要求连接级本地准入，客户端在完成 Noise 后、发出任何业务 RPC 前执行 `connection.admission.describe/password/token/approval`（见 [protocol.md §16.5](protocol.md)）。连接页可输入主机访问密码或请求 Host 本地单次批准；密码与批准策略同时启用时由用户选择方式。仅密码策略且系统安全存储可用时显示「记住」开关并只保存 Host 在密码成功后签发的 token，后续连接先静默使用；批准永不记住。旧 Host 对 `describe` 返回 `METHOD_NOT_FOUND` 时保持原行为；策略启用后其余错误、畸形结果、超时和取消均失败关闭，不继续业务请求。

鸿蒙原生 WebSocket 生成的 `Origin` 可能省略端口。自部署 Server 使用非默认端口时，鸿蒙客户端会在 `X-DSH-Native-Origin` 提供完整 origin。Server 仅在该值与配置完全一致，且系统生成的 `Origin` 仅省略端口时接受连接。请将 `DSH_SERVER_PUBLIC_URL` 配成设备使用的完整地址。

## 工程结构

```text
apps/harmony/
├── AppScope/                     # 应用身份与版本
├── entry/src/main/ets/
│   ├── crypto/                   # Noise IK、X25519、ChaCha20-Poly1305、SHA-256
│   ├── protocol/                 # 帧编解码、安全消息分片与升级序号帧/重排
│   ├── net/                      # Server API、中继/直连传输、RPC、传输升级与 Harness gateway
│   ├── services/                 # 凭据、运行时、网络与生命周期
│   └── pages/                    # ArkUI 界面
├── entry/src/main/resources/rawfile/webrtc-bridge.html
├── entry/src/ohosTest/            # 设备侧测试
├── tests/                        # Node 侧一致性、升级状态机与安全存储失败场景
└── scripts/                      # 签名注入、版本检查与真机烟测
```

## 构建与验证

安装包含 API 26 SDK 的 DevEco Studio，并配置其 `hvigorw`、`ohpm` 和 `hdc` 命令。打开 DevEco Studio 前，先在仓库根目录生成共用的终端资源。生成后可直接打开 `apps/harmony`。

```sh
pnpm --filter @ds-harness-remote/app-core install --frozen-lockfile
node packages/app-core/scripts/build-terminal.mjs apps/harmony/entry/src/main/resources/rawfile/terminal.html
cd apps/harmony
ohpm install --all
# 未签名编译验证：清除产品的 signingConfig 引用，不需要签名凭据。
node scripts/inject-signing.mjs --unsigned
hvigorw --no-daemon assembleHap -p product=default -p buildMode=release
# 验证后还原签名配置文件。
git restore build-profile.json5
```

产物位于 `entry/build/default/outputs/default/`，未签名包不能安装到真机。`*.hap`、构建目录和本机配置均不入库。

在仓库根运行 Node 侧契约检查（CI `quality` 自动执行）：

```sh
pnpm exec vitest run apps/harmony/tests
node apps/harmony/scripts/check-i18n.mjs
node apps/harmony/scripts/bump-version.mjs --check
```

HarmonyOS 验证分为三层，各自覆盖不同边界：

1. **Node 侧契约检查**（`apps/harmony/tests`、`check-i18n.mjs`、`bump-version.mjs --check`）：用 shim 替代鸿蒙 Kit，验证共享 Noise 金标向量、传输升级状态机及安全存储失败路径；它**不**验证 ArkTS 编译、系统 Kit、ArkWeb 或设备生命周期。
2. **SDK 编译检查**（`.github/workflows/harmony-hap.yml`）：在自托管 HarmonyOS SDK runner 上编译 release HAP、debug sideload HAP 以及 `entry@ohosTest` 目标（覆盖 `Crypto.test.ets` 与 `SecureStore.test.ets`），仅证明编译与打包通过，**不等同于**真机执行结果。
3. **真机测试**（原生 `ohosTest` 与真机烟测）：必须在带 Debug 签名的真机上通过 `hdc` 执行：

```sh
# 运行设备侧原生安全与加密 ohosTest（entry_test: Crypto.test.ets / SecureStore.test.ets）
apps/harmony/scripts/run-ohos-test.sh <hdc-device-id>

# 真机端到端连接与崩溃烟测（要求已签名安装、已登录且曾连接目标 Host）
apps/harmony/scripts/smoke.sh <hdc-device-id>
```

烟测会构建、覆盖安装当前应用并重新启动，检查本次启动的连接日志及崩溃记录。现场日志、设备地址和验收结果放 PR 附件或本地忽略目录。

## 签名与 CI

签名材料不得提交。复制 `build-profile.json5` 为被忽略的 `build-profile.local.json5`，通过 DevEco Studio 配置本机签名。`scripts/build-local.sh` 会临时使用该文件，结束时还原原配置；设置 `HVIGORW` 可指定构建命令路径。

`release` Profile 用于应用市场分发，不能仅因为加入设备 UDID 就变成可用 `hdc` 侧载的包。需要侧载验收时，在 DevEco Studio 创建 Debug certificate 和 Debug `.p7b`，把目标设备 UDID 加入该 profile，并确认 `build-profile.local.json5` 的 product 使用 Debug signing config，然后执行：

```sh
cd apps/harmony
scripts/build-sideload.sh
hdc -t <hdc-device-id> install -r entry/build/default/outputs/default/*.hap
```

`build-sideload.sh` 固定使用 `buildMode=debug`，构建结束后恢复仓库中的 `build-profile.json5`。

手动运行 `HarmonyOS HAP` 或通过 `v*` 标签发布时，CI 都会把未签名 HAP 上传到 `harmony-hap` artifact，其中 `release/` 和 `debug/` 分别存放发布包和调试包，`ohosTest/` 存放 SDK 编译检查生成的测试包。标签发布也会将两种包附加到 GitHub Release，文件名分别为 `dsh-remote-harmony-<tag>-unsigned.hap` 和 `dsh-remote-harmony-<tag>-debug-unsigned.hap`。

GitHub 上的未签名 HAP 用于构建验证及开发调试。真机侧载时，使用 DevEco SDK 为 debug HAP 签名，所用调试证书、私钥与 Debug Profile 须配套，Profile 须匹配包名并包含目标设备的 UDID。签名后运行 `hdc -t <hdc-device-id> install -r <signed-hap>`。没有原包名对应应用的签名权限时，可 fork 源码，改用自己注册的包名后构建和签名。

面向普通用户的正式发行走 AppGallery。维护者在受控的发布环境中使用发布证书和 Release Profile 构建签名的 `.app`，再提交审核。

工作流需要安装 SDK、带 `self-hosted` / `harmonyos` 标签的 runner。它仅允许上游仓库运行，不自动执行 fork PR 的代码。手动构建目标分支前须审查代码。

runner 可通过 `~/.config/harmony-env.sh` 导出 `HARMONY_CLT`、`DEVECO_SDK_HOME`、`JAVA_HOME` 与工具 PATH；workflow 会加载该文件并为后续步骤保留 SDK、JDK 环境。该文件由构建机维护，不包含签名口令。

鸿蒙包名为 `dsh.r2049.huawei`，须与华为后台 APP ID、签名 Profile 一致。包名变更会被系统视为另一个应用，不会继承旧包名的本机数据。

## 安全与维护

- 设备私钥与账号 token 使用系统 Asset Store Kit，配置 `DEVICE_UNLOCKED` 与 `NEVER` 同步。写入失败时拒绝明文降级；旧明文私钥仅在安全写入并回读确认后移除。Host 公钥固定记录在 Asset Store 不可用时允许保存于应用沙箱 KV，其内容是公钥，不是凭据。
- 连接准入 token 复用同一 Asset Store 安全存储原语，不进入 preferences 或普通日志。逻辑键严格按规范化 origin、Host/Client 的 deviceId 与 Noise 公开身份、Host 当前 `passwordEpoch` 六元组生成；落盘 alias 仅为其 SHA-256 摘要，不改变作用域隔离。资产存储探测失败时不提供「记住」，读写或删除失败也不会退回明文或其他存储。密码只在待处理的加密 RPC 回调中存在，不在运行时状态、日志或持久化中保留；批准 RPC 每次重新发起，不复用任何记住凭据。
- Host 公钥按设备固定，发生变化即拒绝握手。只有用户确认后才可忘记该记录。
- 业务经 Noise IK 加密；安全消息使用 48 KiB 分片、4 MiB 上限。密码学为独立 ArkTS 实现，修改时必须同步运行共享向量、篡改与重放测试。
- 带内传输升级遵循 [protocol.md](protocol.md) 的同名章节：升级帧在 RTCH 分块前加 `DSHU` + 8 字节大端序号头，序号空间与 Noise 计数器一致；乱序帧进有界重排缓冲（256 帧 / 4 MiB / 5 s 空洞超时），旧腿按 Host 下发水位与 3 s 兜底 drain。传输级别只信 Host 自己验证的 ICE 候选对（`LAN > P2P > TURN > Relay`），客户端提示不能抬高级别；激活后 DataChannel 丢失即关闭隧道交由正常重连恢复。
- 自动日志不记录文件路径、命令、TURN 凭据或上游异常正文。保留连接阶段、耗时、数量等诊断元数据；传输升级只记录 outcome、耗时、字节计数与级别名称，不记录 SDP、候选地址或密文。
- 修改协议、信任边界、刷新或重连时同步共享契约及对应场景测试。UI 文案、排版等使用检查和真机烟测，不添加源码字符串匹配单测。
- 应用版本以 `AppScope/app.json5` 为准；使用 `scripts/bump-version.mjs` 同步设备注册版本回退值，不在文档维护当前构建号。鸿蒙发版独立于 npm / Expo 版本同步。
