# Compatibility

## Current baseline

| Component | Scope |
| --- | --- |
| Remote | See the [source version](../package.json), [Android versionCode](../apps/android/app.json) and [iOS buildNumber](../apps/ios/app.json) |
| Harness development baseline | 0.4.1-alpha.1, Node.js `^24.22.3 || >=26.13.1` |
| Harness 0.3+ | 0.3 and later versions use the official Typert / Session V3 path, subject to Gateway capability checks on connection. Validated against the 0.3.0-alpha.1 source runtime and the 0.3.0-rc.4, 0.4.0-alpha.1, 0.4.0-rc.1, and 0.4.1-alpha.1 npm Gateway contracts. Desktop connections tested in both directions between 0.3.0-rc.5 and 0.4.0-alpha.2 |
| Older Harness | Official Typert / Session V3 paths for 0.2.2 RCs, 0.2.1-rc.5 and 0.2.0-rc.2 / rc.1 |
| Peer range | 0.2.1 / 0.2.2 / 0.2.3 plus 0.3.0 and 0.4.0 prereleases from alpha.1, all prereleases of 0.4.1 through 0.4.9, and stable releases from 0.3.0 onward. Peer acceptance alone does not establish runtime compatibility |
| TUI | Matching standalone `ds-harness-remote-tui` using official Host API modules from the DSH installation; core Android Relay flow validated with dsh-TUI 0.20.1 + Harness 0.2.2-rc.1 |
| DS-Bot | 0.4.6 fixed routes and legacy compatibility plus 0.5.0 Router and Worker Sessions over native RPC; background-task endpoints return `bot/unsupported` on 0.4.5+ Hosts; route coverage is not full mobile E2E coverage |

Harness 0.3.0-rc.4 uses React 19 for Web and Desktop. Remote uses the React and slot registry supplied by Harness. The cross-device Relay validation above used 0.2.2-rc.1.

If the upload status probe returns HTTP 404 or 405 before a remote mode is reported, the upload hook passes the original request to the local uploader. After remote mode is reported, control failures stop the upload until local mode is explicitly confirmed. Remote upload mutations are never replayed locally.

Enable only one Remote Host entry per TUI profile. Use the `ds-harness-remote` CLI for authorization. See the [bundle instructions](../packages/tui/README.md).

## Runtime version discovery

The Host reads the Harness version from the installed `@deepseek-ai/dsh` meta package. Bundle or patch distributions pin the `@deepseek-ai/dsh-*` packages to one version without shipping that meta package; there the Host resolves the same version from the sibling `dsh-app-boot` manifest, which DSH's own `getDshRuntimeVersion()` also reads. The Host's own install location is always consulted before any other location, so a meta package left behind in a global npm prefix never describes the running Host. When neither manifest is reachable from the Host process, set `DSH_REMOTE_HARNESS_VERSION` to the installed DSH version. A Typert Host with an unresolved version advertises the legacy Session v1 wire. A Session V3 Desktop client accepts a legacy Typert Host. A legacy Desktop client rejects a V3 Host with `HARNESS_VERSION_INCOMPATIBLE`.

## Harness carrier and attachments

Harness 0.4.0-alpha.2 uses `location` for file operations and absolute paths for Office previews. Remote resolves the session's execution host and workspace root through `workspaceFiles.scopeOf`: local sessions keep the existing validation; execution-host sessions verify containment in that host's path syntax and write the scope's `hostId` into `location`. A client-supplied `hostId` is only matched against the scope, never trusted. Harness 0.3 and 0.4.0-alpha.1 retain their original file arguments and support only workspace-wide file search.

Harness 0.4 execution-host sessions run workspace Git (status/diff/turn diff) and workspace uploads on the execution host through `execHosts.define()`; local sessions keep the existing local path logic. An execution-host session does not fall back to local paths without `execHosts`: workspace Git reports `WORKSPACE_UNAVAILABLE`, uploads report `UPLOAD_FAILED`, and turn diff has no snapshot. DSH 0.4's OfficeKit currently rejects execution-host previews (`Remote execution-host Office rendering is not supported yet.`); Remote forwards that error, and DSH likewise reports `workspaceFiles/changes` as unsupported on an execution host.

New Hosts aggregate the first page of `session/searchStream` for older clients, including archived sessions. New Desktop clients use `session/search` on older Hosts and filter archived sessions within the single page available. Harness 0.3 Web disables full-text indexing by default. To opt in, keep `path: ':memory:'` and set `openAt: first-search` in the `session-query-sqlite` configuration.

Harness 0.4.0-alpha.1 removed `session/page`. Remote keeps the existing page request on the wire. The 0.4 Host uses `session/events` for history and attachment references. Queue resumption calls `session/resumeQueue` once without replay. Remote does not expose `workspace/updateEnvironment`, `execHostOption` or `worktreeUi`.

Harness 0.3.0-rc.4 supports blocking question countdowns. Selecting an option or focusing the mobile answer field requests a hold for that question. The countdown clears on Host confirmation. Computer Use exposes session apps and icons plus animation and preview availability. Approve application access and system input on the Host.

Harness 0.2.3-alpha.4 moves the model catalog and default model initialization to `models` and file association queries to `desktopFiles`. Remote retains its existing wire endpoint names for older Hosts, mobile clients, and virtual session backends. The Host chooses one native default model initialization endpoint from its installed Harness version and sends the mutation once.

The Host, bundled Remote Client and Android use the official Typert carrier. Hosts without capability discovery or with only the early ApiProxy carrier are rejected. The retired custom `sessions.*`, `session.send`, `permissions.respond` and `sync.from` RPCs are not restored.

- Harness 0.2.2 requires the complete `ImageAttachmentRef`; Android retains byte length and dimensions. The Host bridge sends attachmentId to older Harness. An older client unable to supply the verified reference is explicitly rejected by the new official Gateway.
- Virtual `session/control` sends both legacy key/value and new changes; virtual `session/page` includes cursor and accepts `session/events`.
- DSH Desktop 0.2.2-rc.5's `terminal/watch` returns only session terminals owned by the current device. Native Harness runs `workspaceFiles/search` inside the verified session workspace. Office document preview supports both `officeKit/generation|render` (DSH ≥ 0.2.2-rc.2) and legacy `officeToPdf/generation|render`.
- Local carriers require a live official owner Peer. Missing Peer or event services must fail explicitly; the standalone TUI bundle composes the official Remote APIs.
- Both negotiated capability and `workspaceTypes.available` must permit a backend. Discovering a command or enabling a setting does not prove login or readiness.

## CodeX, ACP and platforms

CodeX uses its independent App Server domain. Cursor, AGY, Pi, OpenCode, Claude, Hermes, Kimi and Copilot use the ACP gateway. Catalog, models, tools and history depend on the actual CLI; see [backend integration](acp-remote.md). A failed backend never falls back to a different backend.

OpenCode v1 native archive requires its authenticated private HTTP API. Pure stdio / v2 builds without that API return unavailable; deletion must not substitute for archive. See the [archive design](acp-remote.md#opencode-与原生归档).

Credential locking targets Linux single-host local ext4/XFS. NFS, SMB and cross-host shared directories are unsupported. Windows Host lock recovery, native iOS, complete backend/approval flows and long network runs remain in [TODO](TODO.md). Stop every Harness process before upgrade or downgrade; see [migration and 0.6.3 downgrade instructions](plugin-integration.md).

Core TUI checks cover session discovery, bidirectional messages, history, file preview/upload, terminal and App restart recovery. They do not cover every TUI command, real approval or other version combinations.
