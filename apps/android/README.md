# DSH Remote for Android

React Native / Expo SDK 57 client for controlling a trusted DeepSeek Harness host over the
[Remote Protocol v1](../../docs/protocol.md) Typert Remote tunnel, including the optional
CodeX App Server domain advertised by the Host.

Harness `0.1.1-rc.2` ApiProxy-only Hosts are no longer supported; capability discovery and a Typert Remote carrier are required.

## Implemented flow

- Configure and health-check a Remote server (defaults to the official
  `https://dsh.r2049.cn`; override at build time with `EXPO_PUBLIC_DSH_REMOTE_SERVER`); sign in
  with the Server account once to register the Android device and rotate its access/refresh
  tokens in SecureStore.
- Open “Switch server” from the sign-in page’s three-dot menu to edit the server
  address in a modal, then save to validate and persist the server used by all login methods.
  Saving refreshes the available login methods from that server; only configured
  OAuth providers are shown, and QR entry points follow their advertised support.
  Switching servers disconnects the old host and clears its credentials and trust.
- Available sign-in methods follow server discovery and can include QQ, Zhihu, GitHub, Google, and email. Supported OAuth providers can switch
  between direct authorization and its own QR code when supported by the Server;
  email uses the password form. Zhihu direct authorization opens the installed
  Zhihu app first and falls back to the browser if it cannot be launched.
- Generate a random Android client identity and keep its private key in Keystore-backed
  `expo-secure-store`.
- List same-account Harness hosts, fetch each host's authorized peer descriptor, verify its
  identity key, and pin it locally; a changed key fails closed and is never silently replaced.
- Rename an online or offline Host from the edit action in device details, without connecting first. The name is saved
  through the hosted Server's account-device API, matching Web management, and updates the
  device list, connected device and saved workspace shortcuts. Servers without this endpoint
  show an error and keep the original name.
- Establish a Noise IK channel over an adaptive transport (WebRTC P2P/TURN with Relay fallback) and
  reject tampered, replayed, or wrong-identity frames.
- Drive the Host through the official Typert Remote Gateway after
  encrypted capability probing:
  browse sessions (including archived ones), create sessions, stream live session frames, send
  text/image prompts, cancel generation, page older history, switch the active model and its
  declared reasoning effort from the host's catalog, manage host workspaces (create with a
  read-only directory browser, rename, delete,
  reorder), and answer approval / question requests through the official Typert event result endpoints.
- Select PNG/JPEG/WebP/GIF images from Android's system picker, preflight the Host-projected image
  limits, preview them in the composer, and carry large native `session/prompt` envelopes through
  the bounded `harness.remote.transfer.*` path. Image processing and provider upload remain on the Host.
- When the Host advertises `codex.appserver.v1`, merge CodeX `project/list` roots into the workspace
  screen without creating local workspaces, show their allowlisted Threads as conversations, page
  `dsh/sessionHistory`, reduce live reasoning/plan/tool frames, send text or system-picker image
  prompts over `codex.app.*`, switch CodeX model/reasoning and fixed permission presets, interrupt
  the active turn, and answer one-time command/file approvals. New CodeX projects register Host-existing directories through the fixed `project/create` operation; they do not create directories or write Harness stores.
- Reconnect after Android network/app lifecycle changes. The connection transport can be
  pinned in Settings (Auto / TURN first / Relay only) and is applied on reconnect.
- Follow the system rotation setting (the app is not locked to portrait). Portrait and landscape
  reuse the same route/connection state; chat content and the composer stay in a readable centred
  column on wide windows, bottom sheets and workspace dialogs are capped by the live window height
  and scroll their bodies on short landscape windows, and the IME inset is re-synced after rotation.
- Sign in by scanning a Server QR code on phones, tablets and other large screens. A **Scan**
  entry on the sign-in screen requests the Server-owned provider list and shows the QR code only
  after it is tapped; the app renders the same-origin `scanUrl` locally, polls the one-time QR
  session and then registers this Android device with the returned account token. Large screens
  use a larger code; browser OAuth and email/password sign-in remain available.
- Show the interface in English, Simplified Chinese, Traditional Chinese, Japanese, Spanish, German, French, Russian, Ukrainian, or Brazilian Portuguese. Follow Android's current locale by default and persist an explicit in-app language choice across launches. Language settings initially show System default, 简体中文, and English; tap “More ...” to expand all languages. A selected additional language keeps the full list visible.
- Show the installed app/build version and the complete open-source repository and latest-release
  addresses in Settings; both addresses open in the system browser.
- Open saved prompts directly from **Prompts** beside the composer's `+` button. Tap a
  prompt to send it, or edit the list in the same panel. Built-in translations, saved overrides,
  deletions, and custom entries use the existing local storage. Files and Terminal remain under `+` → **Tool access**; Trajectory has a chat-header entry.

Android WebRTC uses a pnpm patch and `RemoteWebRtcBinary` to hand incoming
binary frames of 1–16 KiB to JS through JSI. After the first native send,
the existing message event carries a single-use handle scoped to the peer
and channel. The native inbox is capped at 256 frames and 2 MiB across the
module. Frames outside the size range or beyond the budget keep the standard
Base64 path in event order. A missing or out-of-order handle closes the channel.
Rebuild the APK after changing either side of this bridge.

The app does not run in Expo Go because WebRTC includes native code. Use a development build.

## Conversation browsing and local previews

The conversation drawer separates backends and includes title/workspace search, local
favorites, running conversations and recent visits. Codex catalog pages are deduplicated by
native thread ID, retaining the newest complete row; different threads with the same title
remain separate.

Switching conversations immediately shows any retained content while a small fresh history
page loads. Sending stays disabled until the read and new subscription succeed. Obsolete
reads are cancelled, and their late results cannot replace the selected conversation.
Large Codex tool results load when expanded on supporting Hosts; older Hosts retain the
existing bounded-transfer path.

Text drafts, favorites, reading anchors and recent visits are stored encrypted and isolated by
server/account/Host identity. For offline reading, the encrypted cache retains up to 30 recent
message, tool or question entries per conversation, across up to 10 conversations. Cached text
can include reasoning and tool input or output. Image drafts remain in memory.

Settings offers optional last-conversation restoration (off by default), completion/live-input
notifications and system notification settings. Notifications require a live connection and
Android permission; the app does not add a push service. Sign-out and local reset clear private
browsing state. There is no separate conversation-preview cleanup control.

The Host sidebar includes automation tasks: search and filter active/inactive tasks, inspect
rules and records, delete a task, and open its session. Creation and updates use the Host's supported scheduling operations; task execution remains on the Host. Target-platform gaps are tracked in [TODO](../../docs/TODO.md).

## Development

```bash
pnpm install
pnpm --filter @ds-harness-remote/android start
```

To generate and install the native Android development build:

```bash
pnpm --filter @ds-harness-remote/android android
```

The Android `start`, `android`, and `build` commands rebuild the shared protocol, crypto,
WebRTC, and client-core packages first, then verify that the compiled client contains the
Typert Remote, CodeX Remote, and Agent ACP capability paths. This prevents Metro or Gradle from
silently packaging stale workspace `dist` files.

Android Emulator reaches a server on the development machine at `http://10.0.2.2:8080`. Cleartext
HTTP is accepted only for `localhost`, `127.0.0.1`, `10.0.2.2`, and private-network addresses
(RFC1918 LAN ranges, link-local, and CGNAT such as Tailscale) by the client; public addresses and
production servers must use HTTPS/WSS.

## Build and checks

From the repository root, to build the current checkout as a Release APK and install it on a connected phone:

```bash
bash scripts/install-android-release.sh
# With multiple devices:
bash scripts/install-android-release.sh <adb-serial>
```

The script prepares workspace dependencies, runs the Android check, syncs native Android
configuration from Expo, builds for the phone's ABI, and uses `adb install -r` to preserve app
data. It copies the APK to `apps/android/dsh-remote-latest.apk` and prints the installed version.
Node, pnpm, a JDK, and the Android SDK must already be installed. The current Gradle Release
configuration uses the development keystore; this script does not change signing configuration.

```bash
pnpm --filter @ds-harness-remote/android check
pnpm --filter @ds-harness-remote/app-core test
NODE_ENV=production pnpm --filter @ds-harness-remote/android build
pnpm dlx expo-doctor@latest

cd apps/android
pnpm run prepare:workspace
pnpm exec expo prebuild --platform android
cd android
./gradlew assembleDebug
```

When invoking Gradle `:app:assembleRelease` directly after editing workspace packages such as `packages/app-core`, run `pnpm --filter @ds-harness-remote/android run clean:js-bundle` first (`createBundleReleaseJsAndAssets` excludes `node_modules` and can otherwise reuse a stale bundle; `android`/`build` already clear it via `prepare:workspace`). Verify freshness by comparing the hash of `assets/index.android.bundle` inside the APK (Hermes bytecode stores ASCII strings directly and CJK strings as UTF-16LE).

## Structure

```text
packages/app-core/src/
  lib/       URL validation and user-facing errors
  screens/   server sign-in, devices, sessions, chat, settings
  services/  REST, secure storage, secure transport, Remote Runtime, Typert and CodeX clients
  state/     Zustand store plus Harness mux and CodeX frame reducers
  ui/        tokens and reusable mobile components
```

An active remote connection is owned by `services/remote-runtime.ts`, rather than by a
screen. On Android, the runtime starts a low-importance Foreground Service through the
Expo config plugin in `plugins/with-remote-foreground-service.js`; the service keeps the
React Native process eligible while the app is backgrounded. It starts before credential
requests, while the Activity can still start an Android foreground service. The native service
holds a partial CPU wake lock and an RN Headless JS task so Activity pause does not suspend
RPC timeouts, stream processing or transport fallback timers. Neither mechanism keeps the screen on.
Android 13+ requests notification permission on a foreground connection attempt; granting it
shows the ongoing connection notification, which opens the app when tapped. Denying it does
not disable the service, but Android hides its notification from the drawer.
Returning to the app verifies the existing encrypted channel with up to two two-second
probes and reconnects/restores the selected session if both fail or the
connection is already offline. Healthy carriers are retained. While connected, the same
encrypted Host request also runs every 25 seconds (normally a 15-second deadline), independently of
screens and Activity visibility. Resume and periodic checks share a single in-flight probe.
A silent Host path is closed and reported offline even if the socket remains locally open.
An established carrier closing in the background gets up to three jittered recovery attempts
at 5–20, 75–105 and 185–215 seconds from the start of background recovery. A known network
outage pauses attempts. A network return can advance an earlier attempt to within 1–10 seconds,
while the last attempt remains reserved for a late Host. No new background attempt starts
after 240 seconds. A connection must stay up for 30 seconds to renew the background
budget. A timer delivered at least 10 seconds late waits another random 1–10 seconds
within the original deadline. Foreground gateway retries also use jitter.
Auto transport retries a lost WebRTC path over a fresh
Relay connection; explicit TURN/Relay preferences are preserved. Recovery reloads the selected
session and history without resending prompts, answers or terminal input. Transient read or
subscription failures can retry twice on the same carrier after 3–8 and 15–30 seconds.
Replaced connections,
protocol refusals and reauthentication stop automatic retries. Offline chat hides the thinking
indicator until the channel is restored. Recovery reuses the existing foreground service,
Headless JS task and wake lock across failed attempts, rather than attempting to start a new
service from the background. Its notification shows connecting, connected or disconnected /
reconnecting. The service and wake lock are released on exhaustion, including when
the network stays unavailable through the retry window.
Some OEM power managers can freeze a foreground-service app, disable its wake lock and destroy TCP sockets after screen-off. A JS heartbeat cannot prevent this. Wake/reconnect success is different from uninterrupted background networking; remaining platform checks are tracked in [TODO](../../docs/TODO.md).

CodeX stream updates are coalesced in order over a bounded window; completion and approvals drain preceding deltas, unchanged projections retain list data, and retired subscriptions cannot update a reopened session.

The service is stopped when the user disconnects, initial setup fails, recovery is exhausted,
or the connection is refused/replaced. This does not
make a force-stopped process reconnect by itself; that remains an explicit recovery path.
These native changes require rebuilding and reinstalling the APK. Device/OEM battery restrictions
and deep Doze can still suspend networking; a foreground service and wake lock do not exempt
the app from those policies. If necessary, allow notifications and unrestricted battery use in
Android app settings. Long screen-off/background behavior still requires device validation.

Harness conversations expose **Files** and **Terminal** from `+` → **Tool access** through the Host's fixed official Typert allowlist, requiring the native APIs in DSH 0.1.6-alpha.2 or later. Files lists workspace directories and previews UTF-8 text in 200-line pages without mutations; its title-bar Back returns from a file to its directory and closes the panel only at the workspace root, and refresh stays in the title bar. PNG/JPEG/GIF/WebP images and PDFs use bounded `workspaceFiles/stat` / `readBytes` reads, with size, offset, version, and content validation. DOC/DOCX/XLS/XLSX/PPT/PPTX use the Host's existing `officeKit` (or legacy `officeToPdf`) service, when available, and the same PDF viewer. Capable Hosts stream original files and converted PDFs as encrypted binary chunks. Image previews allow up to 100 MiB, PDF previews up to 32 MiB and Office sources up to 50 MiB. The connection limit also applies to the bytes transferred. Unsupported binary formats are not opened as text. HTML files open in a read-only static WebView preview with JavaScript, forms, navigation, file access and external resources disabled (inline CSS and `data:` images only), and can switch back to source text; SVG remains inert text. No Host HTML script or arbitrary link is executed.

PDF.js is pinned and bundled into a local, navigation-blocked WebView with no external resources, PDF scripts, links, forms, or downloads. Documents stay in memory: there is no app-managed plaintext file cache or external viewer handoff. Only one page is rendered at a time with a bounded canvas. Office conversions get a longer client request timeout, but Host limits still apply. Large conversion responses use the existing transfer carrier; mobile limits do not change the Host conversion limits. Encrypted PDFs and text selection in the PDF canvas are not supported. The bounded text overlay is best-effort; TalkBack still needs device validation. External CMaps and WebAssembly decoders are not bundled, so some legacy CJK PDFs or JPEG2000 images may render incompletely. Missing Host fonts are shown as a layout warning. Images are capped at 8192 pixels per side and 16 million pixels total. Closing or navigating away cancels pending reads and discards preview state. Markdown images referenced in chat messages use the same session workspace containment rules and symlink restrictions as `workspaceFiles/*`; images stored outside the session workspace cannot be previewed remotely (write generated charts/images inside the session workspace or view them locally on the Host).

Terminal uses a locally bundled xterm renderer in a navigation-blocked WebView; no CDN is used.
Enable Remote terminal on the Host first. It runs as the Host user, independently of Agent approval.
Each attachment obtains fresh input ownership, recovers a bounded screen snapshot, and stops input
after loss of ownership or connection. Uncertain writes and queued input are never replayed. Closing
the panel releases its follow/retention streams; ending a terminal explicitly terminates it. Host
idle reclamation still applies.

Permission options come from the legacy Session projection or the new `permissionPresets/catalog`
endpoint. Missing catalogs remain an error, never a reason to assume a permissive preset. Update the
Host Remote plugin as well as the app to use new catalogs. CodeX keeps its existing separate controls.

Run `pnpm run prepare:workspace` before invoking Gradle directly: it generates the ignored local
terminal and PDF renderers from pinned xterm and PDF.js packages via `build:renderers`. CI and release
APK jobs run the generators explicitly. Rebuild the APK to include both offline renderers.
The WebView native dependency requires a new APK; a JavaScript-only update to an old APK is insufficient.

Arbitrary tool RPCs remain unavailable. CodeX actions use separate fixed App Server schemas; Host
policy remains authoritative. Native keyboard, TalkBack, and cross-device regression need real-device
validation for this addition.

## AGY workspaces

When the Host enables the Antigravity ACP backend, Android loads its workspace roots and the latest
100 conversations per directory from AGY's own catalog. Selecting a directory can also create a new
blank conversation. History and live frames use `agent.acp.*`; reconnect reloads durable history and
reopens the stream. Replies refresh the conversation title. AGY supports text and PNG/JPEG/WebP/GIF
images (8 MiB each, four per message); image prompts and history use bounded ACP transfers. Images
remain in the Host's private temporary cache for up to 24 hours. The live Android projection stays
in memory and never writes DSH SessionStore or Workspace data; local navigation preferences and drafts follow the encrypted storage rules above. Cursor remains a separate backend.

## Bot mode

The Bot button immediately left of **+** on the Host workspace header switches the
Android view to a DS Bot team. Bot mode shows a Workspace switch immediately left of the three-dot menu;
the menu contains Bot/group creation actions. This is a local navigation choice
and does not change the Host's UI mode. The last Agent/Bot selection is saved per server, account and pinned Host identity and restored when returning to that Host, including after an app restart. Enable `ds-bot` in the connected Harness instance
and use a Remote Host advertising `plugin.route.v1` (with `view-reply` support for
interactive cards).

The native team and conversation views provide Main Bots, Bot/group creation and
editing, duplication/deletion, model/effort selection, group membership, text chat,
live Harness history, questions, one-time approvals, and declarative interactive
cards. Usage and schedules are read-only. The Host forwards the fixed DS-Bot 0.3.6 route allowlist, including management and computer operations; DS-Bot handlers enforce their own authorization. Android exposes its implemented native pages, not every forwarded endpoint. Ordinary Bot messages use DS Bot's own `send` operation; opening a Bot or
group resolves its current identity against the official Harness Session catalog.
Older Host responses, disconnects and replaced connections fail closed. Mutations
are never automatically retried. Team state remains in memory and polling pauses
when the app is backgrounded. Settings translations use the App locale dictionaries.

The main composer in Bot chats and groups saves text drafts in the encrypted local
cache. Reopen the same chat after restarting the app to recover saved text.

DS Bot 0.2.1 support adds `/btw <question>` in private Bot chats, answer/cancel cards,
side questions from earlier parts, and **Continue group** when Bot relays reach the
Host's limit. Update Remote on the Host as well as the Android app. Side questions
use dedicated operations and never fall back to ordinary queued messages on failure
or older Hosts. The Host remains responsible for running and storing these cards;
Android keeps them in memory, outside the Harness transcript.

Cards support native charts (bar, horizontal bar, line, area and donut), sliders,
numbers, choices, toggles and local formulas, with validated input submission.
Charts also offer an exact data table. HTML views show their summary and a notice
to open them on the Host; no model HTML or scripts run in Android. Local calculator
inputs remain usable on display-only history cards, while submissions require a
current pending card.

Roster rows show the latest visible official session outline, excluding internal Bot exchanges; group previews use the Host-provided speaker and message. Roles/members remain the fallback for empty conversations.

Bot conversations collapse intermediate reasoning/tool activity using the shared chat renderer. Pending questions/approvals remain visible, as do Bot cards and group replies. Opening a conversation follows the latest message after layout; manually scrolling upward stops following.

Create a Bot directly with **+** beside **My team**, or create a group with **+** beside **Groups**. Conversation details use compact icon rows for edit/main/duplicate, with deletion separated in red.

New Bots ask only for a name and optional model; omitted model/avatar settings use official Host defaults. New groups ask for a name and members, leaving administrator selection to the Host. Roles, instructions, reasoning effort and group administration remain in Edit. Creation calls the existing official create-bot/create-room operations directly.

### Saving workspace files

The file preview header offers Save to phone. On Android 10 and newer it writes to the system Downloads folder using MediaStore, without directory access permission. Android 8–9 use the system directory picker. Saves allow 1 GiB on LAN or direct P2P, 20 MiB on TURN or Relay (100 MiB with active membership), and 20 MiB on unknown paths. Saves use a temporary app-cache file, deleted after completion or cancellation; normal preview does not create this download cache. Incomplete MediaStore entries are not published. A short toast confirms successful saves. Repeated saves verify the source version and local export before transferring again. For older exports without a version record, Android 10+ asks before downloading a matching name and size again. The offline cache retains up to 500 MiB of encrypted data. Android also remembers verified exports that exceed the cache budget.

## Live task notifications

Android 16 and later can promote an active task notification (running turns,
pending approvals, and unanswered questions) to a system Live Update; running
tasks with a start timestamp show a live timer, while waiting states show short
status text. The notification also supplies Xiaomi Focus and Samsung Now Bar
presentation data on compatible devices. Tapping the notification opens the
pending attention inbox or the corresponding conversation. When no active task
remains, the live surface clears back to the standard ongoing connection
notification, while pending-input, completion, and failure alerts are posted as
separate notifications when enabled outside the active conversation.

On Xiaomi devices running Android 17, active tasks use a standard ongoing
notification instead of requesting a promoted Live Update. This avoids the
system's low-contrast text on light notification cards. Task updates, timers,
and tap-to-open remain available; Android Live Update pinning is not requested.

ColorOS 16 and later (Android 16+, on OPPO, OnePlus, and realme devices)
surface active tasks in Fluid Cloud / Live Alerts through standard Android 16
Live Updates; no vendor scene identifier or extra build flag is needed. Enable
the per-app Live Updates / Fluid Cloud toggle in system settings (for example,
under *Notifications & status bar* for the app—labeled *Live Alerts* or
「流体云显示实时活动」 depending on system language and firmware; lock screen
and banner options are optional). That switch is independent of the standard
notification permission and may be off by default (such as on sideloaded
builds). Earlier OS versions without Android 16 Live Updates (including ColorOS
15 and earlier) remain on the standard ongoing notification path.

For vendor-approved builds, set `DSH_VIVO_ATOMIC_SCENE` (vivo or iQOO) or
`DSH_HUAWEI_LIVE_EVENT` (Huawei Android APK) to the identifier approved for this
app's remote task notifications before running Expo prebuild. Each option enables
local create, update and end notifications for that vendor. Builds without a scene
identifier use the Android notification path. Display depends on the device software,
app eligibility and the user's notification settings.
