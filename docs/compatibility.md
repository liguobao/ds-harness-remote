# Compatibility

## Current baseline

| Component | Scope |
| --- | --- |
| Remote | See the [source version](../package.json), [Android versionCode](../apps/android/app.json) and [iOS buildNumber](../apps/ios/app.json) |
| Harness development baseline | 0.3.0-rc.2 (Host / API / Gateway / Client UI / TUI), Cordis 4.2.0, Schemastery 3.20.0, Node.js `^24.22.3 || >=26.13.1` |
| Harness 0.3+ | 0.3 and later versions use the official Typert / Session V3 path, subject to Gateway capability checks on connection. Validated against the 0.3.0-rc.2 official Gateway, Session V3, Client UI types, and Cordis 4.2.0 runtime. The standalone TUI bundle (`packages/tui`, `packages/tui-plugin`) is upgraded to 0.3.0-rc.2 dependencies and passes offline bundle checks; live dsh-TUI verification still rests on the historical 0.2.2-rc.1 record |
| Older Harness | Official Typert / Session V3 paths for 0.2.2 RCs, 0.2.1-rc.5 and 0.2.0-rc.2 / rc.1 |
| Peer range | 0.2.1 / 0.2.2 / 0.2.3 and 0.3.0-alpha.1 or later, without a DSH upper version bound; range acceptance is not runtime validation of every version |
| TUI | Matching standalone `ds-harness-remote-tui` (dependencies upgraded to 0.3.0-rc.2); core Android Relay flow validated with dsh-TUI 0.20.1 + Harness 0.2.2-rc.1 |
| DS-Bot | Fixed named routes aligned with 0.4.6 (plus legacy compat for <0.4.6); background-task endpoints return `bot/unsupported` on 0.4.5+ Hosts; route coverage is not full mobile E2E coverage |

Harness 0.3.0-rc.2 uses React 19 for Web and Desktop. Remote uses the React and slot registry supplied by Harness. The cross-device Relay validation above remains historical 0.2.2-rc.1 evidence.

## 0.3.0-rc.2 delta assessment

- The 0.3.0-rc.2 delta centers on promoting Computer Use to a built-in item (`plugins.item.control`, `pluginNavigation.openItem`), relaxing deprecated `agent-loop.agents` config validation, and fixing session-panel activity fold budgets. Remote does not reference rewind or CUA; CUA and app-cast are outside this remote-access support scope.
- Cordis 4.2.0 and Schemastery 3.20.0 remain unchanged. Official Gateway authorization remains capability-driven at connection time; a matching version never grants access by itself.
- DSH's built-in `remote-connection` / Device Hub covers browser sign-in and device management for the same Host. It is not the account-bound Noise/WebRTC P2P device model used here; this change does not merge the two identity models or their logout, ownership, and credential semantics.
- 0.3.0-rc.2 publishes all Client UI packages and the four previously missing TUI session helper packages (`dsh-session-stats`, `dsh-session-turn-outline`, `dsh-session-log-export`, `dsh-workspace-changes`), bringing both the Web/Desktop Host plugin and the standalone TUI packages onto the 0.3.0-rc.2 baseline.

If the upload status probe returns HTTP 404 or 405 before a remote mode is reported, the upload hook passes the original request to the local uploader. After remote mode is reported, control failures stop the upload until local mode is explicitly confirmed. Remote upload mutations are never replayed locally.

Enable only one Remote Host entry per TUI profile. Use the `ds-harness-remote` CLI for authorization. See the [bundle instructions](../packages/tui/README.md).

## Runtime version discovery

The Host reads the Harness version from the installed `@deepseek-ai/dsh` meta package. Bundle or patch distributions pin the `@deepseek-ai/dsh-*` packages to one version without shipping that meta package; there the Host resolves the same version from the sibling `dsh-app-boot` manifest, which DSH's own `getDshRuntimeVersion()` also reads. The Host's own install location is always consulted before any other location, so a meta package left behind in a global npm prefix never describes the running Host. When neither manifest is reachable from the Host process, set `DSH_REMOTE_HARNESS_VERSION` to the installed DSH version. A Typert Host with an unresolved version advertises the legacy Session v1 wire. A Session V3 Desktop client accepts a legacy Typert Host. A legacy Desktop client rejects a V3 Host with `HARNESS_VERSION_INCOMPATIBLE`.

## Harness carrier and attachments

Harness 0.2.3-alpha.4 moves the model catalog and default model initialization to `models` and file association queries to `desktopFiles`. Remote retains its existing wire endpoint names for older Hosts, mobile clients, and virtual session backends. The Host chooses one native default model initialization endpoint from its installed Harness version and sends the mutation once.

The Host, bundled Remote Client and Android use the official Typert carrier. Hosts without capability discovery or with only the early ApiProxy carrier are rejected. The retired custom `sessions.*`, `session.send`, `permissions.respond` and `sync.from` RPCs are not restored.

- Harness 0.2.2 requires the complete `ImageAttachmentRef`; Android retains byte length and dimensions. The Host bridge sends attachmentId to older Harness. An older client unable to supply the verified reference is explicitly rejected by the new official Gateway.
- Virtual `session/control` sends both legacy key/value and new changes; virtual `session/page` includes cursor and accepts `session/events`.
- DSH Desktop 0.2.2-rc.5's `terminal/watch` returns only session terminals owned by the current device. Native Harness runs `workspaceFiles/search` inside the verified session workspace. Office document preview supports both `officeKit/generation|render` (DSH ≥ 0.2.2-rc.2) and legacy `officeToPdf/generation|render`.
- Local carriers require a live official owner Peer. Missing Peer or event services must fail explicitly; the standalone TUI bundle composes the official Remote APIs.
- Both negotiated capability and `workspaceTypes.available` must permit a backend. Discovering a command or enabling a setting does not prove login or readiness.

## CodeX, ACP and platforms

CodeX uses its independent App Server domain. Cursor, AGY, Pi, OpenCode, Claude, Hermes and Kimi use the ACP gateway. Catalog, models, tools and history depend on the actual CLI; see [backend integration](acp-remote.md). A failed backend never falls back to a different backend.

OpenCode v1 native archive requires its authenticated private HTTP API. Pure stdio / v2 builds without that API return unavailable; deletion must not substitute for archive. See the [archive design](acp-remote.md#opencode-与原生归档).

Credential locking targets Linux single-host local ext4/XFS. NFS, SMB and cross-host shared directories are unsupported. Windows Host lock recovery, native iOS, complete backend/approval flows and long network runs remain in [TODO](TODO.md). Stop every Harness process before upgrade or downgrade; see [migration and 0.6.3 downgrade instructions](plugin-integration.md).

Core TUI checks cover session discovery, bidirectional messages, history, file preview/upload, terminal and App restart recovery. They do not cover every TUI command, real approval or other version combinations.
