# Remote 插件安装指南

[English](installation.md)

安装入口只保留 `scripts/install.sh`，不提供 Windows、独立卸载或 Token 包装脚本。

## DSH 插件页在线更新

DSH 0.2.2 起，**从 npm 安装**的 Remote 可在 **扩展 / 插件管理 → ds-harness-remote** 中检查版本并确认更新。更新由 DSH 官方插件管理器执行；支持热更新的宿主会先停止旧版再安装新版，失败或取消时尝试恢复旧版。恢复也可能失败，请以插件页的最终结果为准；宿主要求重启时按提示重启。

GitHub、本地目录、`file:` 和 `link:` 安装不会出现官方在线更新入口。要改用 npm，在同一 Desktop 的官方 `dsh` 启动器中执行：

```sh
dsh plugin --profile desktop add -w ds-harness-remote@latest
```

Web Host 改用实际启动它的 `dsh`、`DSH_HOME` 和 profile（通常为 `web`）。切换安装来源后按宿主提示重启，再回插件页检查版本；不要删除 profile 或 Remote 凭据目录。

本机 Remote 弹窗只有在 registry 检查发现新版、且官方管理器确认该安装可更新时，才提供在线升级；其他安装来源保留发布页链接。更新 Remote 会中断它承载的连接，请在运行该插件的本机操作。升级或降级前停止全部 Harness 进程并备份 profile 与凭据，锁与降级步骤见[接入指南](plugin-integration.md)。

## Linux：DSH + 一次性注册 + 开机自启

Linux 安装器仍需 root 权限。新安装默认创建独立的 `dsh` 系统用户。服务和 Remote 工具以 `dsh` 身份运行。

### 安装

下载并检查脚本后运行。下面的命令让 Token 在 root Shell 中隐藏输入，不写入命令行参数或 shell 历史：

```sh
curl -fsSL https://dsh.r2049.cn/app/install.sh -o install.sh
# 检查下载的脚本内容后执行：
sudo -H bash -c '
  read -r -s -p "一次性 Host 注册 Token: " token; printf "\n"
  DSH_REMOTE_REGISTRATION_TOKEN="$token" bash ./install.sh
'
```

若已在 root Shell 中，可去掉 `sudo -H`。

仓库更新不会自动部署到托管入口。旧的线上脚本可能仍要求 root 的 PATH 中有 Node.js。`sudo` 可能看不到通过 `nvm` 安装的 Node.js。若已检出本仓库，可将上面命令中的 `./install.sh` 改为 `./scripts/install.sh`。更新后的仓库脚本在新安装中使用私有 Node.js，无需加载原用户的 nvm。若 `dsh` 用户自己安装了 nvm，可用 `DSH_COMMAND` 指向其可执行文件。

脚本执行：

1. Linux 新安装检查 `DSH_COMMAND` 或已管理的 launcher。显式 launcher 必须能以 `dsh` 身份运行。macOS 和显式 root 兼容模式仍可使用 PATH 中的 DSH。
2. 找不到 DSH 时，在 `/opt/ds-harness-remote/runtime.*` 中安装官方 Node.js 24.22.3、DSH 与插件管理所需的私有 pnpm 12.25.1。Node.js 归档按[官方校验清单](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt)中的固定 SHA-256 校验。稳定 launcher 为 `/opt/ds-harness-remote/bin/dsh`，重复运行会复用。
3. 使用官方 `dsh plugin` 安装或更新所选 profile 的 Remote，默认 `web` profile 和 npm `latest`。
4. 传入 Token 时，通过既有 Host 注册码接口兑换并保存设备凭据。Token 不写入日志、服务配置或持久设备凭据字段；不是模型 API Key。
5. 创建 `dsh` 系统用户及其私有 home。检查 profile 的官方 Web Host 入口。配置 systemd **系统服务**并启动匹配实例。无需登录或开启 linger。

脚本不修改系统 Node.js、全局 PATH 或 npm 配置，不通过 apt/yum 等安装系统依赖。首次引导要求 Linux x64/arm64、兼容官方 Node.js 二进制的运行库，以及已有的 `curl`、`tar`、`sha256sum`。自动服务需要 systemd 系统管理器可用；非 systemd 容器可用 `DSH_REMOTE_AUTOSTART=0` 跳过服务配置。

未传 Token 时跳过注册，可随后在 Remote 登录；服务进程运行不等于 Host 已完成账号授权或已经在线。首次启动还可能受网络、端口和模型服务配置影响。

### 查看服务

默认 profile 的服务：

```sh
sudo systemctl status ds-harness-remote-web.service
sudo systemctl is-enabled ds-harness-remote-web.service
```

服务 Web 端口只绑定 `127.0.0.1`。脚本确认的是 systemd 进程状态，不代替客户端上的 Host 在线验收。

### 重复安装和安全边界

Remote 凭据存于 `$DSH_HOME/ds-harness-remote`。Linux 新安装的 `DSH_HOME` 是 `/var/lib/ds-harness-remote/.dsh`。安装器处理凭据时，以及升级后首次启动时，都会在读取或创建凭据前自动迁移旧 `remote` 目录，无需手动迁移命令或重新配对。

迁移前校验 Remote 已知目录结构、设备公私钥配对、信任指纹、凭据设备 ID 和 Server scope 哈希，不能只凭目录名认定归属；未知文件或记录不一致时停止迁移。整体移动保留身份、Server 隔离、Token 和信任记录。

已确认归属的目录若因权限、文件占用或跨文件系统而无法移动，且原目录仍完整、目标目录仍不存在，在凭据树外保存回退记录，本进程和后续进程统一使用原目录，不新建替代身份、不清空授权；无法保存回退记录时停止启动，但不改动凭据。升级/重启时应停止旧 Harness 实例；新旧目录同时存在，或发现锁、符号链接时，迁移停止，不合并、不覆盖凭据。

旧安装器使用 `/opt/dsh-remote` 和 `dsh-remote-<profile>.service`，新版不自动迁移这些名称；安装器发现归属本项目的旧服务仍运行或启用时，会在改包前拒绝继续。按新默认值重装前，先停用旧服务（默认 profile：`sudo systemctl disable --now dsh-remote-web.service`）。旧 `dsh-remote` 设置不再自动导入，重装后请重新配置 Remote。

- 普通更新无需再次提供 Token；一次性 Token 已消费后不能重复使用。
- 已有 Host 凭据时拒绝静默覆盖。换绑账号前，应停止原 Host 并通过官方入口退出登录，再使用新 Token。
- 若已注册成功、随后服务启动失败，凭据仍保留；修复环境后不带 Token 重跑。
- 服务带有规范化 `DSH_HOME` 归属标记。只允许更新匹配 home 的安装器管理服务；不同 home、无标记的旧服务和符号链接均不接管。
- 已有 root 服务不会自动迁移到 `dsh`。先停止服务并备份完整 profile 与凭据。核对身份和文件所有权后再手动迁移。原服务继续更新时，显式设置 `DSH_SERVICE_USER=root`，并保持原 `DSH_HOME`。
- profile 的 Web 能力和服务归属在 Token 兑换之前预检查。`headless`、SDK 和终端类 profile（含 `dsh-tui`）不自动生成 Web 服务；可设置 `DSH_REMOTE_AUTOSTART=0`，自行管理进程。TUI profile 请安装同版本独立 [ds-harness-remote-tui 组合包](../packages/tui/README.md)，只启用一个 Remote Host entry。
- 仅启动/重启归属匹配的管理服务，不自动停止其他 DSH 进程。使用同一 home 的旧前台进程应先手动退出，避免连接抢占或端口冲突。
- 不自动迁移或删除旧服务、runtime，不删除凭据；凭据目录按上述规则迁移。不提供自动回滚。引导安装中途失败的私有目录可能保留，便于检查。

### 已有 root 服务

若要继续使用原 Host 身份和 root 服务，按原服务的 launcher 和 `DSH_HOME` 更新。例如，当前服务使用 `/opt/dsh-remote/bin/dsh` 和 `/root/.dsh` 时：

```sh
sudo -H env DSH_SERVICE_USER=root DSH_HOME=/root/.dsh \
  DSH_COMMAND=/opt/dsh-remote/bin/dsh bash ./install.sh
```

此命令需要使用包含 `DSH_SERVICE_USER` 支持的安装脚本。托管脚本尚未更新时，可在本仓库中运行 `./scripts/install.sh`。

若要改用独立的 `dsh` 用户和新的 Host 身份，先停用原服务，再备份原 profile 与凭据。把旧 unit 移出 systemd 目录。然后用新注册码运行「安装」小节的命令。不要设置 `DSH_SERVICE_USER=root`。旧凭据不会复制到新用户。

```sh
sudo systemctl show ds-harness-remote-web.service -p ExecStart -p WorkingDirectory -p FragmentPath
sudo systemctl disable --now ds-harness-remote-web.service
sudo test ! -e /root/dsh-root-backup
sudo test ! -e /root/ds-harness-remote-web.service.root-backup
sudo cp -a /root/.dsh /root/dsh-root-backup
sudo mv /etc/systemd/system/ds-harness-remote-web.service /root/ds-harness-remote-web.service.root-backup
sudo systemctl daemon-reload
```

先核对服务的实际 `ExecStart`、`WorkingDirectory` 和 unit 路径。路径不同时，按实际值修改命令。每条命令成功后再执行下一条。新的 Host 身份需要新的注册码，或在安装后重新登录。

## macOS：复用已有 Desktop / CLI

macOS 使用普通用户：

```sh
curl -fsSL https://dsh.r2049.cn/app/install.sh | bash
```

优先使用 `~/Applications` 或 `/Applications` 的 Desktop 官方 launcher，否则 PATH 中的 `dsh`。两者都有时优先 Desktop；都没有才停止，不安装 Desktop、DSH 或 Node.js，不创建服务。

Desktop 默认 `desktop` profile，独立 CLI 默认 `web`，可用 `DSH_COMMAND` / `DSH_PROFILE` 显式选择。Token 注册使用同一安装入口，安装后仍需手动重启所选 Desktop/CLI 实例。不传 Token 时在 Remote 登录界面或独立 `ds-harness-remote login` CLI 登录。

Desktop 也可打开 **扩展 / 插件管理**，从 npm 安装：

```text
ds-harness-remote@latest
```

普通独立 CLI 不能管理保留的 `desktop` profile，必须使用 Desktop 官方 launcher。

## 参数和环境变量

| 配置 | 含义 |
| --- | --- |
| `DSH_COMMAND` | 已有 launcher 路径；显式指定却找不到时失败，不静默换实例 |
| `DSH_PROFILE` | 所选 profile；独立默认 `web`，Desktop 默认 `desktop` |
| `DSH_HOME` | Linux 新安装固定为 `/var/lib/ds-harness-remote/.dsh`；root 兼容模式和 macOS 保留已有值 |
| `DSH_SERVICE_USER` | Linux 默认为 `dsh`；已有 root 服务可显式设为 `root` |
| `REMOTE_VERSION` | Remote 版本，默认 npm `latest` |
| `INTELLIGENT_UI` | 为 `1` 时同时把 Intelligent UI 安装到同一 profile；默认 `0` |
| `INTELLIGENT_UI_VERSION` | `INTELLIGENT_UI=1` 时的 Intelligent UI 版本，默认 npm `latest` |
| `DSH_VERSION` | Linux 缺少 DSH 时的新安装版本，默认 npm `latest`，不升级已有 DSH |
| `DSH_REMOTE_REGISTRATION_TOKEN` | 一次性 Host 注册 Token；推荐通过隐藏输入传入 |
| `DSH_REMOTE_AUTOSTART=0` | Linux 跳过系统服务配置/启动，仍要求 root |
| `DSH_INSTALL_ROOT` | Linux 私有引导安装根目录，默认 `/opt/ds-harness-remote`，必须是绝对路径 |
| `DSH_SYSTEMD_DIR` | 系统 unit 目录，默认 `/etc/systemd/system`；普通部署不要修改 |

也接受 `bash install.sh --token '<一次性Token>'` 或位置参数，但它们可能出现在进程列表和 shell 历史中。不要使用 shell trace/debug 执行带凭据的命令。Token 无效、过期或已消费时注册明确失败。

## 停用和卸载

先停用 Linux 系统服务（按实际 profile 替换 `web`）：

```sh
sudo systemctl disable --now ds-harness-remote-web.service
```

然后使用同一 launcher、profile 和 `DSH_HOME` 执行官方插件移除命令，例如新引导安装的默认路径：

```sh
sudo sh -c 'cd /var/lib/ds-harness-remote && exec runuser -u dsh -- env -i HOME=/var/lib/ds-harness-remote DSH_HOME=/var/lib/ds-harness-remote/.dsh PATH=/opt/ds-harness-remote/bin:/usr/local/bin:/usr/bin:/bin /opt/ds-harness-remote/bin/dsh plugin --profile web remove -w ds-harness-remote'
```

Desktop 使用官方插件管理移除。不会自动删除 runtime、profile、设备凭据或服务 unit。Windows 用户仍可使用官方插件管理或已有 Harness 官方命令，但本仓库不再提供 Windows 安装脚本。

## 下载源与验证范围

域名不可访问时，将 `https://dsh.r2049.cn/app` 换为 `https://raw.githubusercontent.com/liguobao/ds-harness-remote/main/scripts`。托管入口在部署更新前可能仍提供旧脚本。

模拟下载、systemctl 和目标目录的烟测不等于干净 Linux 服务器的完整下载安装、真实 Token 兑换或重启自启验收。上线前应在目标服务器检查服务状态，并从客户端确认 Host 在线。本仓库修改不会自动部署线上脚本。
