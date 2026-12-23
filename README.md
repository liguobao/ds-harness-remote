<p align="center">
  <img src="docs/images/hero-en.png" alt="DeepSeek Harness Remote — Connect once. Ready everywhere." width="100%">
</p>

<p align="center">
  <strong>English</strong>
  &nbsp;·&nbsp;
  <a href="docs/README.zh.md">中文</a>
  &nbsp;·&nbsp;
  <a href="docs/README.ja.md">日本語</a>
  &nbsp;·&nbsp;
  <a href="docs/README.pt-BR.md">Português</a>
</p>

<p align="center">
  <a href="docs/README.md"><img src="https://img.shields.io/badge/Documentation-blue?logo=googledocs&amp;logoColor=white" alt="Documentation"></a>
  <a href="https://dsh.r2049.cn/app"><img src="https://img.shields.io/badge/Web-4D6BFE?logo=googlechrome&amp;logoColor=white" alt="Web"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/releases/latest"><img src="https://img.shields.io/badge/Android-3DDC84?logo=android&amp;logoColor=white" alt="Android"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/issues/20"><img src="https://img.shields.io/badge/iOS-000000?logo=apple&amp;logoColor=white" alt="iOS"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ds-harness-remote"><img src="https://img.shields.io/npm/v/ds-harness-remote?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <a href="apps/server/README.md"><img src="https://img.shields.io/badge/Self--hosting-Docker-2496ED?logo=docker&amp;logoColor=white" alt="Self-hosting"></a>
  <a href="https://dshfind.com/en/plugins/liguobao/ds-harness-remote?ref=badge"><img src="https://dshfind.com/api/badge/liguobao/ds-harness-remote?metric=downloads&amp;lang=en" alt="dshfind downloads"></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/177732" target="_blank"><img src="https://trendshift.io/api/badge/repositories/177732" alt="liguobao%2Fds-harness-remote | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

## Connect once. Ready whenever you are.

Continue using your DeepSeek Harness instance from a phone, computer, or browser. Return to the same Harness session from whichever device is with you.

Harness keeps running on your work computer, with the same workspaces, tools, and project setup. DS Harness Remote is simply another window into that environment.

The DeepSeek Harness desktop edition is supported. Install the latest release:

`ds-harness-remote`

## Features

- Access your local Harness instance remotely from the web, a PC, or a mobile device: DSH first, with Codex, Cursor, and Antigravity support too.
- DeepSeek Harness Desktop is ready to use after installation, with its native interface and no separate desktop conversation UI.
- Create workspaces, configure models, and switch conversation models with the same smooth workflow as local use.
- **[Cross-device model sharing](docs/model-sharing.md)** — Use models shared by a remote host over an end-to-end encrypted connection. Your Agent runs locally, and your conversation stays on your device. Share once, use everywhere.
- No public listening port or public IP is required on the Harness Host. Connect from anywhere with internet access over a bidirectional end-to-end encrypted channel.
- Prefer P2P connections, use TURN relay nodes worldwide, and fall back to multiple Server Relays when needed.
- Access workspace files, read-only previews, remote terminals, and authorized local development-service previews through the native Harness sidebar.
- Harness loads [Remote Tools](docs/remote-tools.md) on demand. Your Agent can discover hosts and workspaces, create and manage Harness sessions, read history, wait for tasks, request interruptions, and transfer authorized files.
- Open native workspaces for Codex via App Server and for Cursor, Google Antigravity, Pi, OpenCode, Claude Code, Harness Agent, and other tools via ACP. Browse files and use terminals remotely.
- Clients are available across Android, iOS, Web, and native DSH.
- Multiple clients can connect to the same Harness Host simultaneously, with RPC calls and streams isolated per connection.

## Supported clients

| Client | Form | Status | Notes |
| --- | --- | --- | --- |
| DSH plugin | Remote sidebar | Supported | Control other devices or act as a Host—the choice is yours! |
| Web | Browser page | Supported | Open [https://dsh.r2049.cn](https://dsh.r2049.cn); reuses the native Harness interface |
| Android | Native app | Supported | Download the APK from [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest); see the [Android guide](apps/android/README.md) |
| HarmonyOS | Native app | Supported | Download from [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) |
| DSH Go | A standout app by ccch1mneyyy | Supported | See [ccch1mneyyy/dsh-go: run DSH directly on your phone or control DSH on your computer remotely.](https://github.com/ccch1mneyyy/dsh-go) |
| iOS | TestFlight beta | Beta | Not publicly released; see [issue #20](https://github.com/liguobao/ds-harness-remote/issues/20) |
| dsh-TUI | Standalone Host bundle + CLI | Core device checks passed | Install matching `ds-harness-remote-tui`; see [tested versions and limits](docs/compatibility.md). The installer does not create a Web service for it |
| Linux | Cloud server | Supported | Sign in on the [official website](https://dsh.r2049.cn/) to install with one command. |

Several clients can connect to the same Host at once; RPC calls and streams are isolated per connection.

## Install

### DeepSeek Harness Desktop support

Open **Extensions / Plugin management** in DeepSeek Harness Desktop, choose installation
from npm, and enter this package:

`ds-harness-remote`

Restart Desktop afterward. Its official `dsh` launcher can also install the package
with `dsh plugin --profile desktop add -w ds-harness-remote`.

On DSH 0.2.2+, npm installations support version checks and updates in Plugin management, with an attempt to restore the previous version if hot updating fails. GitHub and local link installations must switch to npm first; see [online updates](docs/installation.md#online-updates-in-dsh-plugin-management).

### Linux one-command installation

Visit [https://dsh.r2049.cn](https://dsh.r2049.cn/), sign in, and obtain an installation authorization code to install with one command.

### Native Android client

Download the latest APK from [GitHub Releases](https://github.com/liguobao/ds-harness-remote/releases/latest), and sign in to the same account to see your Hosts.

Keep conversations connected across multiple workspaces at once, and use **Bot mode**, powered by [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot).

## DSH Go — DeepSeek Harness in your pocket: run it locally on your phone or control your computer remotely.

[ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) has built-in support for the ds-harness-remote protocol. You can run DeepSeek Harness locally on your phone or connect to your computer remotely.

After installing the ds-harness-remote plugin in DSH Go on your phone, you can also connect to the phone’s DSH from your computer or the web and use Mobile Use seamlessly.

### iOS client

- [Join the beta](https://github.com/liguobao/ds-harness-remote/issues/20)

## Quick start

1. Open **Remote** from the DeepSeek Harness sidebar.
2. Choose a sign-in method, such as Zhihu, GitHub, Google, or QQ.
3. On another device, install the same plugin in DeepSeek Harness and sign in as described in steps 1–2. Alternatively, use Remote Web, iOS, Android, or DSH Go directly without installing a plugin.
4. Select an online Host, then choose an existing workspace or browse remote directories to open one.

By default, Remote uses this project's hosted Server at [https://dsh.r2049.cn](https://dsh.r2049.cn).

If you’re outside Asia, you can also use [https://ds-harness-remote.com](https://ds-harness-remote.com).

For self-hosting, use the repository's [minimal Server](apps/server/README.md). The current version includes WebRTC LAN/P2P/TURN coordination (TURN requires your own coturn deployment) and an encrypted Relay Server, but does not provide the full hosted Remote Web experience.

## Screenshots

### Desktop

On another computer, select an online Host and open its Harness or ACP workspace. Sessions run directly inside the native Harness interface, with live host status and end-to-end encrypted P2P route diagnostics in the header.

<p align="center">
  <img src="docs/images/desktop-showcase-en.png" alt="DSH Desktop remote session with P2P Noise IK route diagnostics and multi-agent Workspace Hub" width="100%">
</p>

To prevent this computer from controlling other Hosts, open the Host list at [https://dsh.r2049.cn/](https://dsh.r2049.cn/) and enable **Controlled only**. This device will no longer see other devices under your account, while Web and other clients can still connect to it remotely.

### Android

Switch across online Hosts, ACP backends, and DS-Bot rooms in one drawer; send text or image prompts, preview delivered files, inspect native Git diffs, and open remote terminals in light or dark mode.

<p align="center">
  <img src="docs/images/mobile-showcase-en.png" alt="Android client showcasing multi-host ACP drawer, native chat with file delivery, and native Git diff review" width="100%">
</p>

Mobile Settings includes a global **Compact conversations** switch, off by default and applied when a conversation is next opened.

When both ends support filtering, the Host omits successful routine tool calls from history. Messages, errors, file deliveries and live updates remain available. Older Hosts with compact mode only shorten tool details. Turn the setting off and reopen the conversation to load full history.

## How it works

```text
DSH Desktop / Remote Web / Android
  ↔ authenticated, end-to-end encrypted channel
Remote Plugin on the Host
  ↔ supported Harness or optional Codex workspace support
Harness sessions/workspaces or Codex projects
```

The Harness Host does not need a public listening port. Connect from anywhere with internet access over ds-harness-remote’s bidirectional end-to-end encrypted channel.

The client switches to the selected Host’s native Harness API, keeping the original workspaces, tools, and permission flows on that computer.

You can also edit Harness and plugin settings on the remote host. Available options depend on which settings Harness and each plugin expose through the official settings API.

## Experimental ACP workspaces

The Host runs local ACP-capable Agents and forwards prompts, streamed replies, and approvals through ds-harness-remote. Each Agent keeps its own workspaces and sessions; only session translation for DSH is performed, without writing to Harness storage.

All Agent backends start disabled. Enable each backend in the Host Remote settings before use.

Supported backends:

- **Codex** — connects through App Server, using the shared workspace entry.
- **Cursor** — connects through the CLI's ACP interface.
- **Antigravity (AGY)** — connects through an adapter for its stream-json CLI.
- **Pi Agent (experimental)** — detects Pi and `pi-acp` after you enable it. Tools use Host permissions. Tools do not request confirmation by default.
- **OpenCode** — connects through `opencode acp`, with workspaces and history. Session archiving requires a build with the authenticated API; unarchive is not yet available.
- **Claude** — connects through a locally authorized `claude-agent-acp`; enable it in settings. Supports text and approvals; images are not yet supported.
- **Hermes** — connects through `hermes acp`; enable it in settings. Supports text, images, streamed output, approvals, and model selection.
- **Kimi** — connects through `kimi acp`; enable it in settings. Supports text, images, streamed output, approvals, and model/thinking/mode selection.
- **Copilot** — connects through `copilot --acp`; enable it in settings. Supports text, streamed output, per-action approvals, and model/reasoning effort/mode selection.

Claude, Hermes, Kimi, and Copilot also support direct file and terminal access, subject to the Host's workspace boundaries and terminal settings.

Setup and adapter development: [Agent workspace integration guide](docs/acp-remote.md).

Model selection for Cursor, Claude, Hermes, Kimi, Copilot, Pi, OpenCode, and AGY on Desktop/Android uses the Host's actual model catalog as determined by the Agent’s ACP interface.

Reasoning effort options depend on what the backend provides. Cursor uses a separate process per session, so model changes do not affect other conversations.

## End-to-end encryption

Harness business traffic is encrypted on the Client and decrypted only by the selected Host using the fixed `Noise_IK_25519_ChaChaPoly_SHA256` suite.

Connections must pass both same-account membership and locally pinned device identity key checks.

The service can coordinate connections and observe necessary network metadata, but it cannot read session messages, prompts, tool output, workspace paths, or remote file contents.

See [End-to-end encryption](docs/end-to-end-encryption.md) for the handshake, key lifecycle, visible metadata, replay protection, and security limits.

## Network and transport

The Host connects out to the Server. LAN uploads and local DSH Web access can open temporary listeners on eligible local addresses. Router port forwarding is unnecessary.

Remote negotiates paths in the order `LAN -> P2P -> TURN -> Relay`.

When WebRTC is unavailable or cannot connect, it falls back to the encrypted WebSocket Relay.

Every path carries the same Noise ciphertext and keeps the same Host/Client identity boundary.

See [Network and transport](docs/network.md) for the topology, control and data planes, NAT behavior, fallback, reconnect semantics, and current validation status.

## Security

- On LAN and P2P paths, data bypasses the Server except for connection coordination. TURN uses the open-source coturn server; Relay mode forwards traffic over WebSocket.
- Session traffic is end-to-end encrypted. The service relays ciphertext without storing session plaintext or device private keys.
- Same-account devices connect without extra confirmation; see [device trust and permissions](docs/end-to-end-encryption.md#2-设备身份与信任).
- [Remote Tools injection](docs/remote-tools.md) — optional `remote_*` session tools; enabled by default and configurable in detailed Remote settings.
- Interactive terminals use the Host-local `terminal.enabled` switch (on by default). They run as the Host user, independently of Agent approvals.
- General tool RPC and remote desktop are not exposed.
- The workspace picker lists folders only and returns bounded, read-only directory metadata.
- Remote file preview cannot write, delete, upload, execute, or open a path in an external application.
- Markdown images referenced in chat messages follow the same session workspace containment rules and symlink restrictions as `workspaceFiles/*`. Images stored outside the session workspace (or reached through symlinks) cannot be previewed remotely; write generated charts or images inside the session workspace or view them locally on the Host.
- Codex Remote / Agent ACP is optional, can be disabled, and follows the same encrypted Host permission boundary as the rest of Remote.
- Removing a device revokes its credentials, membership, and active Remote connections.

## FAQ

**Do I need a public IP or port forwarding?**

No. The Host connects to the Server without a public listening port.

**Can the service read my conversations?**

No. The service relays ciphertext only. Routing, authorization, presence and rate limiting require control metadata such as account and device ownership, online status, connection times and `connectionId`; prompts, conversation content, tool input and output, workspace paths and file preview contents stay unreadable.

**Which machine can act as a Host?**

Any signed-in Harness instance with the Remote plugin installed can act as a Host, whether on Windows, macOS, Linux, or even DSH Go.

**Can several devices connect to one Host at the same time?**

There is currently no limit on concurrent client connections, with RPC calls and streams isolated per connection.

**Which Harness versions are supported?**

The current baseline is `dsh-v0.2.3-alpha.4`; `dsh-v0.2.1-rc.5` and `0.2.0` rc.2 / rc.1 remain compatible on the same official carrier. See the [compatibility guide](docs/compatibility.md).

Harness `0.1.1-rc.2` ApiProxy support has been removed from the Host plugin, its bundled Remote client, and Android. Use a Host with the official Typert Remote carrier; Hosts that only provide ApiProxy or lack capability discovery are rejected, with no fallback.

CodeX/ACP keep their independent data planes, and Desktop projections use Typert in memory.

**Why does the Linux installer require root?**

It configures a systemd system service, so the Host, Agent tools and remote terminals run with root privileges. Only expose it to trusted accounts.

**Can I install the iOS app directly?**

It is in TestFlight beta today and not publicly released; see [issue #20](https://github.com/liguobao/ds-harness-remote/issues/20).

**Why do sidebar plugins differ in Remote mode?**

The Harness interface and its sidebar plugins load from the device where you opened Harness. Switching to a remote Host redirects standard Harness workspace, session, and plugin-manager calls to that Host, but it does not load the Host's plugin frontends. Extra Typert/HTTP endpoints registered by local plugins only reach the remote Host after Host authorization and fail without falling back to the local route; unregistered HTTP routes, `dynamicCordisRunner`, and desktop actions stay local. To use a sidebar plugin such as recent activity while connected remotely, enable it on this device too. Local-only entries remain visible because they still act on this device.

**Can I change what Enter does in the Web composer?**

Yes. In the Web client, open **Plugins → Remote settings → Web composer keys** and choose Enter sends, Enter newline (Ctrl/Cmd+Enter sends), or Ctrl/Cmd+Enter newline. The preference is stored in this browser and applies only to this device.

**How is this different from frp, a tunnel, or remote desktop?**

Conventional server-based TCP port forwarding routes traffic through a Server, making its bandwidth a potential bottleneck.

This project probes four connection modes in sequence to establish P2P connections even in complex network environments.

Remote desktop captures the entire computer screen and reproduces it on the client, placing demands on upload and download bandwidth as well as computer performance.

This project encrypts and transmits only the messages needed by the native Harness conversation interface. General tool RPC and desktop control are not exposed, and permissions and approvals remain on the Host.

Tailscale, CF Turn, and UU Remote are also excellent solutions; choose whichever fits your needs.

## Recommended plugins

### Intelligent UI

[Intelligent UI](https://github.com/dreamfarer-space/deepseek-harness-intelligent-ui) lets models answer with cards, tables, charts, and forms. The Android client renders them natively and lists the plugin under **Plugins → Remote ready**, where you can enable or disable it and edit live settings.

### [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot)

DS Bot is a bot plugin for DeepSeek Harness (dsh) that turns dsh into a bot. You can chat and work with the bots you create.

## Documentation

- [Plugin guide](packages/plugin/README.md)
- [Installation guide](docs/installation.md)
- [Codex Remote technical notes](docs/codex-remote.md)
- [ACP Remote / Agent adapter notes](docs/acp-remote.md)
- [Documentation index](docs/README.md)
- [Contributing guide](.github/CONTRIBUTING.md) ([简体中文](docs/CONTRIBUTING.zh.md))
- [End-to-end encryption](docs/end-to-end-encryption.md)
- [Network and transport](docs/network.md)
- [Remote Protocol](docs/protocol.md)
- [Development status and roadmap](docs/TODO.md)
- [Changelog](docs/CHANGELOG.md)
- [Privacy policy](docs/PRIVACY.md)
- [Android guide](apps/android/README.md)
- The current development baseline is `dsh-v0.2.3-alpha.4`; validation scope is documented in [the compatibility guide](docs/compatibility.md).

## Links

- Friendly link: [DSH Go](https://github.com/ccch1mneyyy/dsh-go) — DeepSeek Harness in your pocket: run it locally on your phone or control your computer remotely. Remote integration is available.
- Friendly link: [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) — terminal-first Harness client; Remote Host integration uses the standalone `ds-harness-remote-tui` bundle.
- Friendly link: [akazwz/hostc](https://github.com/akazwz/hostc) — Expose a local dev server at a public HTTPS URL with one command. Supports WebSockets and hot reload. Free to use on Cloudflare Workers, with no account required.
- Friendly link: [LINUX DO](https://linux.do/)
- Friendly link: [Cyber Liu Kanshan](https://kanshan.r2049.cn/)

## Star History

<a href="https://www.star-history.com/?repos=liguobao%2Fds-harness-remote&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
 </picture>
</a>

## Contributors

`ds-harness-remote` is proudly community-driven. We believe that great open-source tools are not built by code alone, but by everyone who uses them, explores edge cases, refines explanations, or shares an idea.

No matter your background, your involvement is deeply valued:

- **Submit Issues**: Share bug reports, feature proposals, or user experience thoughts.
- **Docs & Localization**: Improve guides, polish explanations, or help keep English, Chinese, and Japanese docs in sync.
- **Testing & Cross-Platform**: Run the project across your devices (Desktop / Web / Android) and tell us how it feels in real environments.
- **Code & Review**: Tackle open tasks, fix bugs, implement features, or help review community Pull Requests.

Ready to get started? Read the [Contributing Guide](.github/CONTRIBUTING.md) ([简体中文](docs/CONTRIBUTING.zh.md)) for environment setup, verification commands, and PR guidelines.

<p align="center">
  <a href="https://github.com/liguobao/ds-harness-remote/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=liguobao/ds-harness-remote&max=100" alt="Contributors" />
  </a>
</p>

<p align="center">
  <em>Thanks to all the wonderful contributors who make this project possible!</em>
</p>

## Connection diagnostics

On Android, reproduce the problem, then open **Settings → Diagnostics → Export connection log** and choose a folder to save the `.txt` file. It contains up to 500 recent diagnostic events from the current app process; restarting the app clears the buffer. Credentials and conversation content are excluded.

On the Host, enable **Debug logging** in **Plugins → Remote settings**. The setting is saved and takes effect immediately; turn it off after troubleshooting (restores `info`). Look for `[ds-harness-remote]` in the Host log, or `desktop.log` on Desktop. Manual configuration also accepts `logLevel: debug`.

## Project status and trademarks

This is an independent community project and is not an official DeepSeek product.
DeepSeek and related names and marks belong to their respective owners.

## License

[MIT](packages/plugin/LICENSE)
