# Local Session list aggregation

This feature adds an alternative to the whole-window Remote target switch. Selecting a remote Workspace from the Remote panel keeps the current window on the local Host and projects the remote Host's native DSH Sessions and Workspaces into the local list. Remote Workspace titles are shown as `Host name · original Workspace title`.

## Enable

Set `sessionAggregation.enabled: true` on the `ds-harness-remote` plugin entry. It defaults to `false`, so existing installations keep their behaviour until they opt in. Restart DSH after editing the option.

## Use

1. Keep the remote DSH, its plugin and Host authorization online under the same DS Harness Remote account as this computer.
2. Choose the remote Host and a Workspace in Remote. Keep the desired DSH and optional Codex/ACP rows checked, then press the bottom sync action. The selection adds the Host to the local view instead of replacing the Gateway target.
3. After the refresh, open the remote Workspace and Session in the normal local sidebar. Prompt admission, streamed output, approvals, questions and Session actions use the native UI.
4. Open Remote again to see the aggregated Hosts and use **Disconnect remote Sessions** to return to the pure local view. The source list is process-local and is also empty after a DSH restart.

## Scope

- Native DSH Sessions and Workspaces are supported, along with optional Codex, Copilot and other ACP virtual Workspaces. Checked non-DSH Workspaces start a dedicated virtual Harness until unchecked, disconnected or DSH closes. When no checkboxes are confirmed, the original whole-window Remote behaviour remains available with aggregation disabled.
- No local data migration occurs. Remote identities are scoped as `remote~<device id>~<native id>`; only matching requests are forwarded to the owning Host.
- For a filtered Host, Workspace membership is re-read when Sessions are listed or searched and when a new-Session event arrives, so newly created or reassigned Sessions can appear without reloading the page. The Remote picker reloads a Host's Workspace directory each time that Host is selected. A newly created remote Workspace itself appears in the sidebar after the local workspace stream sends a new baseline or after a page refresh. Session output uses the normal `session/follow` stream, while list-level status uses forwarded events.
- Offline remote requests fail instead of falling back to local execution. Remote content is never written to the local SessionStore.

## Session presentation

The sidebar presents connected remote DSH Sessions in a separate **Remote sessions** section, grouped by source project/Workspace with collapsible headers and a Session count. Every Session row has a device icon and a hover source card with the Session title, relative time, original Workspace title and Host name. The synthetic remote Workspace folders remain in the local Workspace model for the New Session picker but are hidden from the sidebar's native Workspace groups. Blank sessions (including the active blank session), archived, subagent and side Sessions stay hidden. Collapsed-project state is remembered locally.

Hovering a remote Session uses the same dark card as a local Session and shows its remote cwd, source project, Host, relative time and idle/running status. Hover actions expose the native Session context menu (ellipsis), Archive, and Pin/Unpin; right-click opens the same native Session context menu for that remote id.

Native DSH Remote Sessions that have no Workspace membership are still listed in the remote section, in their own **Ungrouped** group rather than under a project that happens to share their cwd. Sessions from a checked Codex/ACP virtual source are different: a Session missing from that source's membership snapshot is grouped under its checked Workspace by matching cwd, or by an unambiguous folder-name fallback. For the native **Ungrouped** count, ungrouped DSH Sessions are accounted under one hidden remote Workspace; that accounting-only membership is kept separate from the original `sourceSessionIds` used for client-side project grouping.

The Remote picker keeps its original Host and Workspace layout. Checkboxes appear at the start of the original Workspace rows: DSH Workspaces are checked by default, and any can be unchecked to restrict the projection to the selected projects.

## Selectable DSH and non-DSH workspaces

Every original DSH, Codex, Copilot, Cursor, Antigravity, Pi, OpenCode, Claude, Hermes, Kimi and custom ACP workspace row starts with a checkbox. Only checked workspaces join the local aggregation graph; checked non-DSH workspaces start their virtual Harness. Clicking a row toggles its checkbox but does not connect immediately: edit as many boxes as needed, then press the bottom button to apply the whole set in one operation. Existing aggregation is not changed until confirmation. Their Sessions use the same remote Session list, project grouping, hover card and native actions. A virtual Harness holds its connection lease until unchecked, disconnected or DSH closes. Selection state is process-local.
